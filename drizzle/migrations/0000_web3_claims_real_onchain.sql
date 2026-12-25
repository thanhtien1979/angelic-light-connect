ALTER TABLE public.reward_ledger DROP CONSTRAINT IF EXISTS reward_ledger_reward_type_check;
ALTER TABLE public.reward_ledger ADD CONSTRAINT reward_ledger_reward_type_check CHECK (
  reward_type = ANY (ARRAY['meditation_completion','reflection_note','chat_message','daily_login','bonus','purchase','refund','usage','admin_adjustment','web3_claim'])
);

CREATE TABLE public.web3_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  network text NOT NULL,
  chain_id bigint NOT NULL,
  token_address text NOT NULL,
  from_address text,
  to_address text NOT NULL,
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','submitted','confirmed','refunded','needs_review')),
  tx_hash text UNIQUE,
  tx_nonce bigint,
  block_number bigint,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  confirmed_at timestamptz,
  refunded_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX web3_claims_user_created_idx ON public.web3_claims (user_id, created_at DESC);
-- one in-flight claim per user
CREATE UNIQUE INDEX web3_claims_one_inflight_per_user ON public.web3_claims (user_id) WHERE status IN ('reserved','submitted');
-- one claim being signed per network at a time (keeps treasury nonces from colliding)
CREATE UNIQUE INDEX web3_claims_one_signing_per_network ON public.web3_claims (network) WHERE status = 'reserved';

GRANT SELECT ON public.web3_claims TO authenticated;
GRANT ALL ON public.web3_claims TO service_role;
ALTER TABLE public.web3_claims ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can view own web3 claims" ON public.web3_claims
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

-- Refund: only a claim that has not been finalised; idempotent.
CREATE OR REPLACE FUNCTION public.web3_claim_refund(p_claim_id uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
DECLARE
  v_claim public.web3_claims%ROWTYPE;
  v_balance bigint;
BEGIN
  SELECT * INTO v_claim FROM public.web3_claims WHERE id = p_claim_id FOR UPDATE;
  IF NOT FOUND OR v_claim.status NOT IN ('reserved','submitted') THEN
    RETURN false;
  END IF;

  UPDATE public.user_camly_coins
     SET total_coins = total_coins + v_claim.amount, updated_at = now()
   WHERE user_id = v_claim.user_id
   RETURNING total_coins INTO v_balance;
  IF NOT FOUND THEN
    INSERT INTO public.user_camly_coins (user_id, total_coins, lifetime_coins)
    VALUES (v_claim.user_id, v_claim.amount, 0)
    RETURNING total_coins INTO v_balance;
  END IF;

  INSERT INTO public.reward_ledger (user_id, amount, reward_type, description, reference_id, balance_after, created_by, is_admin_action)
  VALUES (v_claim.user_id, v_claim.amount::integer, 'refund',
          'Hoàn lại CAMLY: nhận thưởng Web3 không thành công (' || left(coalesce(p_reason,'unknown'), 200) || ')',
          v_claim.id::text, v_balance, v_claim.user_id, false);

  UPDATE public.web3_claims
     SET status = 'refunded', failure_reason = left(coalesce(p_reason,'unknown'), 500),
         refunded_at = now(), updated_at = now()
   WHERE id = p_claim_id;
  RETURN true;
END;
$$;

-- Reserve: check every rule and debit the balance in one transaction.
CREATE OR REPLACE FUNCTION public.web3_claim_reserve(
  p_user_id uuid, p_amount bigint, p_network text, p_chain_id bigint, p_token_address text, p_to_address text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
DECLARE
  v_balance bigint;
  v_new_balance bigint;
  v_id uuid := gen_random_uuid();
  v_day_start timestamptz := date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc';
  v_stale record;
BEGIN
  IF p_user_id IS NULL OR p_amount IS NULL OR p_amount < 100 OR p_amount > 1000000 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_amount');
  END IF;

  -- Claims that never reached the signing step were never broadcast: give the coins back.
  FOR v_stale IN SELECT id FROM public.web3_claims WHERE status = 'reserved' AND created_at < now() - interval '10 minutes' LOOP
    PERFORM public.web3_claim_refund(v_stale.id, 'expired_before_broadcast');
  END LOOP;

  SELECT total_coins INTO v_balance FROM public.user_camly_coins WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR v_balance < p_amount THEN
    RETURN jsonb_build_object('ok', false, 'code', 'insufficient_balance', 'balance', coalesce(v_balance, 0));
  END IF;

  IF EXISTS (SELECT 1 FROM public.web3_claims WHERE user_id = p_user_id AND status IN ('reserved','submitted')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'claim_in_progress');
  END IF;

  IF (SELECT count(*) FROM public.web3_claims WHERE user_id = p_user_id AND created_at >= v_day_start AND status <> 'refunded') >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'daily_limit');
  END IF;

  IF EXISTS (SELECT 1 FROM public.web3_claims WHERE user_id = p_user_id AND created_at > now() - interval '60 seconds') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cooldown');
  END IF;

  IF EXISTS (SELECT 1 FROM public.web3_claims WHERE network = p_network AND status = 'reserved') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'network_busy');
  END IF;

  BEGIN
    INSERT INTO public.web3_claims (id, user_id, amount, network, chain_id, token_address, to_address, status)
    VALUES (v_id, p_user_id, p_amount, p_network, p_chain_id, lower(p_token_address), lower(p_to_address), 'reserved');
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'code', 'network_busy');
  END;

  UPDATE public.user_camly_coins
     SET total_coins = total_coins - p_amount, updated_at = now()
   WHERE user_id = p_user_id
   RETURNING total_coins INTO v_new_balance;

  INSERT INTO public.reward_ledger (user_id, amount, reward_type, description, reference_id, balance_after, created_by, is_admin_action)
  VALUES (p_user_id, (-p_amount)::integer, 'web3_claim',
          'Nhận thưởng Web3: ' || p_amount || ' CAMLY về ví ' || left(p_to_address, 8) || '...' || right(p_to_address, 4) || ' (' || p_network || ')',
          v_id::text, v_new_balance, p_user_id, false);

  RETURN jsonb_build_object('ok', true, 'claim_id', v_id, 'new_balance', v_new_balance);
END;
$$;

-- Record the signed transaction's hash BEFORE it is broadcast.
CREATE OR REPLACE FUNCTION public.web3_claim_mark_submitted(p_claim_id uuid, p_tx_hash text, p_nonce bigint, p_from_address text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
BEGIN
  UPDATE public.web3_claims
     SET status = 'submitted', tx_hash = lower(p_tx_hash), tx_nonce = p_nonce,
         from_address = lower(p_from_address), submitted_at = now(), updated_at = now()
   WHERE id = p_claim_id AND status = 'reserved';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.web3_claim_confirm(p_claim_id uuid, p_block_number bigint)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
BEGIN
  UPDATE public.web3_claims
     SET status = 'confirmed', block_number = p_block_number, confirmed_at = now(), updated_at = now()
   WHERE id = p_claim_id AND status = 'submitted';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.web3_claim_flag_review(p_claim_id uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $$
BEGIN
  UPDATE public.web3_claims
     SET status = 'needs_review', failure_reason = left(coalesce(p_reason,'unknown'), 500), updated_at = now()
   WHERE id = p_claim_id AND status = 'submitted';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.web3_claim_refund(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.web3_claim_reserve(uuid, bigint, text, bigint, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.web3_claim_mark_submitted(uuid, text, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.web3_claim_confirm(uuid, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.web3_claim_flag_review(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.web3_claim_refund(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.web3_claim_reserve(uuid, bigint, text, bigint, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.web3_claim_mark_submitted(uuid, text, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.web3_claim_confirm(uuid, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.web3_claim_flag_review(uuid, text) TO service_role;