import { useState, useEffect, useCallback, useRef } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useWallet } from "@/hooks/useWallet";
import { useCamlyCoin } from "@/hooks/useCamlyCoin";
import { toast } from "sonner";

export type Web3ClaimStatus = "reserved" | "submitted" | "confirmed" | "refunded" | "needs_review";

export interface Web3Claim {
  id: string;
  amount: number;
  network: string;
  network_name: string;
  to_address: string;
  status: Web3ClaimStatus;
  tx_hash: string | null;
  explorer_url: string | null;
  block_number: number | null;
  failure_reason: string | null;
  required_confirmations: number | null;
  confirmations?: number;
  created_at: string;
}

export interface Web3ClaimConfig {
  configured: boolean;
  network: string;
  network_name: string;
  required_confirmations: number | null;
  token_address: string | null;
  min_amount: number;
  max_amount: number;
  max_per_day: number;
  cooldown_seconds: number;
}

const DEFAULT_CONFIG: Web3ClaimConfig = {
  configured: false,
  network: "bsc",
  network_name: "BNB Chain (BSC)",
  required_confirmations: null,
  token_address: null,
  min_amount: 100,
  max_amount: 1000000,
  max_per_day: 3,
  cooldown_seconds: 60,
};

const POLL_INTERVAL_MS = 8000;
const isPending = (c: Web3Claim) => c.status === "reserved" || c.status === "submitted";

async function callClaimFunction(body: Record<string, unknown>) {
  const { data: session } = await supabase.auth.getSession();
  if (!session.session) return { ok: false as const, status: 401, data: { error: "Vui lòng đăng nhập lại" } };
  const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/claim-web3-reward`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${session.session.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

export const useWeb3Rewards = () => {
  const { user } = useAuth();
  const { walletAddress } = useWallet();
  const { balance, refetch: refetchBalance } = useCamlyCoin();
  const [config, setConfig] = useState<Web3ClaimConfig>(DEFAULT_CONFIG);
  const [claimHistory, setClaimHistory] = useState<Web3Claim[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const [todayClaimCount, setTodayClaimCount] = useState(0);
  const historyRef = useRef<Web3Claim[]>([]);
  historyRef.current = claimHistory;

  const fetchClaimHistory = useCallback(async () => {
    if (!user) return;
    setIsLoadingHistory(true);
    try {
      const res = await callClaimFunction({ action: "overview" });
      if (!res.ok) throw new Error(res.data?.error || "Failed to fetch");
      setConfig(res.data.config);
      setClaimHistory(res.data.claims || []);
      setTodayClaimCount(res.data.today_count || 0);
    } catch (error) {
      console.error("Error fetching claim history:", error);
    } finally {
      setIsLoadingHistory(false);
    }
  }, [user]);

  useEffect(() => {
    fetchClaimHistory();
  }, [fetchClaimHistory]);

  // Ask the server to verify one claim on the blockchain and store the result.
  const refreshClaim = useCallback(async (claimId: string) => {
    const res = await callClaimFunction({ action: "status", claim_id: claimId });
    if (!res.ok || !res.data?.claim) return null;
    const updated: Web3Claim = res.data.claim;
    const previous = historyRef.current.find((c) => c.id === claimId);
    setClaimHistory((list) => list.map((c) => (c.id === claimId ? updated : c)));
    if (previous && previous.status !== updated.status) {
      if (updated.status === "refunded") {
        setTodayClaimCount((n) => Math.max(0, n - 1));
      }
      if (updated.status === "refunded" || updated.status === "confirmed") {
        await refetchBalance();
      }
    }
    return updated;
  }, [refetchBalance]);

  // While a claim is waiting for the blockchain, keep verifying it.
  const pendingIds = claimHistory.filter(isPending).map((c) => c.id).join(",");
  useEffect(() => {
    if (!pendingIds) return;
    const ids = pendingIds.split(",");
    const run = () => ids.forEach((id) => { void refreshClaim(id); });
    run();
    const timer = setInterval(run, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [pendingIds, refreshClaim]);

  const lastClaimTime = claimHistory.length > 0 ? new Date(claimHistory[0].created_at) : null;

  const getCooldownRemaining = useCallback((): number => {
    if (!lastClaimTime) return 0;
    const elapsed = (Date.now() - lastClaimTime.getTime()) / 1000;
    return Math.max(0, Math.ceil(config.cooldown_seconds - elapsed));
  }, [lastClaimTime, config.cooldown_seconds]);

  const canClaim = useCallback((): { ok: boolean; reason?: string } => {
    if (!user) return { ok: false, reason: "Vui lòng đăng nhập" };
    if (!config.configured) return { ok: false, reason: "Tính năng nhận thưởng về ví chưa được kích hoạt" };
    if (!walletAddress) return { ok: false, reason: "Vui lòng kết nối ví Web3" };
    if (claimHistory.some(isPending)) return { ok: false, reason: "Đang có một giao dịch chờ blockchain xác nhận" };
    if (balance.total_coins < config.min_amount) return { ok: false, reason: `Cần tối thiểu ${config.min_amount} CAMLY` };
    if (todayClaimCount >= config.max_per_day) return { ok: false, reason: `Đã đạt giới hạn ${config.max_per_day} lần/ngày` };
    const cooldown = getCooldownRemaining();
    if (cooldown > 0) return { ok: false, reason: `Đợi ${cooldown}s trước khi nhận tiếp` };
    return { ok: true };
  }, [user, config, walletAddress, claimHistory, balance.total_coins, todayClaimCount, getCooldownRemaining]);

  // Sends the claim. Resolves with the claim once the transaction is on its way —
  // that is NOT yet a success: the claim stays "submitted" until the blockchain confirms it.
  const claimToWallet = useCallback(async (amount: number): Promise<Web3Claim | null> => {
    const check = canClaim();
    if (!check.ok) {
      toast.error(check.reason);
      return null;
    }
    if (!Number.isInteger(amount) || amount < config.min_amount) {
      toast.error(`Tối thiểu ${config.min_amount} CAMLY`);
      return null;
    }
    if (amount > balance.total_coins) {
      toast.error("Số dư không đủ");
      return null;
    }

    setIsClaiming(true);
    try {
      const res = await callClaimFunction({ action: "claim", amount });
      if (!res.ok || !res.data?.claim) {
        toast.error(res.data?.error || "Không gửi được giao dịch");
        await refetchBalance();
        await fetchClaimHistory();
        return null;
      }
      const claim: Web3Claim = res.data.claim;
      setClaimHistory((list) => [claim, ...list.filter((c) => c.id !== claim.id)]);
      setTodayClaimCount((n) => n + 1);
      await refetchBalance();
      return claim;
    } catch (error) {
      console.error("Claim error:", error);
      toast.error("Mất kết nối khi gửi giao dịch. Vui lòng xem Lịch sử nhận thưởng để biết trạng thái.");
      await fetchClaimHistory();
      await refetchBalance();
      return null;
    } finally {
      setIsClaiming(false);
    }
  }, [canClaim, config.min_amount, balance.total_coins, refetchBalance, fetchClaimHistory]);

  return {
    config,
    claimHistory,
    isLoadingHistory,
    isClaiming,
    todayClaimCount,
    lastClaimTime,
    claimableBalance: balance.total_coins,
    canClaim,
    claimToWallet,
    refreshClaim,
    getCooldownRemaining,
    refetchHistory: fetchClaimHistory,
    MAX_CLAIMS_PER_DAY: config.max_per_day,
    MIN_CLAIM_AMOUNT: config.min_amount,
  };
};
