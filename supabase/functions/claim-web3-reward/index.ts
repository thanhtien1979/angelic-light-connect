import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { ethers } from "npm:ethers@6";
import { z } from "npm:zod@3";
import { decideClaim } from "./verify.ts";

const MAX_CLAIMS_PER_DAY = 3;
const MIN_CLAIM_AMOUNT = 100;
const MAX_CLAIM_AMOUNT = 1000000;
const COOLDOWN_SECONDS = 60;
// A reserved claim that is not signed within this time is abandoned without broadcasting.
const SIGNING_DEADLINE_MS = 60_000;

interface NetworkInfo {
  name: string;
  chainId: number;
  rpc: string;
  confirmations: number;
  explorer: string;
  legacyGas: boolean;
}

const NETWORKS: Record<string, NetworkInfo> = {
  bsc: { name: "BNB Chain (BSC)", chainId: 56, rpc: "https://bsc-dataseed.binance.org", confirmations: 15, explorer: "https://bscscan.com/tx/", legacyGas: true },
  bsc_testnet: { name: "BNB Chain Testnet", chainId: 97, rpc: "https://bsc-testnet-rpc.publicnode.com", confirmations: 15, explorer: "https://testnet.bscscan.com/tx/", legacyGas: true },
  ethereum: { name: "Ethereum", chainId: 1, rpc: "https://ethereum-rpc.publicnode.com", confirmations: 12, explorer: "https://etherscan.io/tx/", legacyGas: false },
  polygon: { name: "Polygon", chainId: 137, rpc: "https://polygon-bor-rpc.publicnode.com", confirmations: 30, explorer: "https://polygonscan.com/tx/", legacyGas: false },
};

const ERC20_ABI = [
  "function transfer(address to, uint256 value) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
];
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");

const BodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("overview") }),
  z.object({ action: z.literal("claim"), amount: z.number().int().min(MIN_CLAIM_AMOUNT).max(MAX_CLAIM_AMOUNT) }),
  z.object({ action: z.literal("status"), claim_id: z.string().uuid() }),
]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface ChainConfig {
  networkId: string;
  network: NetworkInfo;
  tokenAddress: string;
  rpcUrl: string;
  privateKey: string;
}

/** Returns null when the payout wallet or token is not set up: nothing can be sent. */
function loadConfig(): { networkId: string; network: NetworkInfo | null; chain: ChainConfig | null } {
  const networkId = (Deno.env.get("WEB3_CLAIM_NETWORK") || "bsc").trim().toLowerCase();
  const network = NETWORKS[networkId] ?? null;
  const token = (Deno.env.get("CAMLY_TOKEN_ADDRESS") || "").trim();
  let pk = (Deno.env.get("WEB3_TREASURY_PRIVATE_KEY") || "").trim();
  if (pk && !pk.startsWith("0x")) pk = "0x" + pk;
  if (!network || !ethers.isAddress(token) || !/^0x[0-9a-fA-F]{64}$/.test(pk)) {
    return { networkId, network, chain: null };
  }
  return {
    networkId,
    network,
    chain: {
      networkId,
      network,
      tokenAddress: ethers.getAddress(token),
      rpcUrl: (Deno.env.get("WEB3_RPC_URL") || "").trim() || network.rpc,
      privateKey: pk,
    },
  };
}

function makeProvider(c: ChainConfig) {
  return new ethers.JsonRpcProvider(c.rpcUrl, c.network.chainId, { staticNetwork: true });
}

const CLAIM_COLUMNS = "id, amount, network, to_address, status, tx_hash, block_number, failure_reason, created_at, submitted_at, confirmed_at, refunded_at";

function publicClaim(row: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  if (!row) return null;
  const net = NETWORKS[String(row.network)];
  return {
    ...row,
    network_name: net?.name ?? row.network,
    explorer_url: row.tx_hash && net ? `${net.explorer}${row.tx_hash}` : null,
    required_confirmations: net?.confirmations ?? null,
    ...extra,
  };
}

const RESERVE_ERRORS: Record<string, { status: number; message: string }> = {
  invalid_amount: { status: 400, message: `Số lượng phải từ ${MIN_CLAIM_AMOUNT} đến ${MAX_CLAIM_AMOUNT} CAMLY` },
  insufficient_balance: { status: 400, message: "Số dư CAMLY không đủ" },
  claim_in_progress: { status: 409, message: "Bạn đang có một giao dịch chờ xác nhận. Vui lòng đợi giao dịch đó hoàn tất." },
  daily_limit: { status: 429, message: `Đã đạt giới hạn ${MAX_CLAIMS_PER_DAY} lần nhận/ngày` },
  cooldown: { status: 429, message: `Vui lòng đợi ${COOLDOWN_SECONDS} giây giữa hai lần nhận` },
  network_busy: { status: 503, message: "Hệ thống đang xử lý một giao dịch khác. Vui lòng thử lại sau ít phút." },
};

// deno-lint-ignore no-explicit-any
type Admin = any;

/** Looks at the chain and moves a broadcast claim to confirmed / refunded / needs_review, or leaves it. */
async function verifyClaim(admin: Admin, claimId: string, chain: ChainConfig | null) {
  const { data: claim } = await admin
    .from("web3_claims")
    .select("id, user_id, amount, network, chain_id, token_address, from_address, to_address, status, tx_hash, tx_nonce, created_at, submitted_at")
    .eq("id", claimId)
    .maybeSingle();
  if (!claim) return { confirmations: 0 };

  if (claim.status === "reserved") {
    // Never broadcast: the hash is always stored before sending.
    if (Date.now() - new Date(claim.created_at).getTime() > 10 * 60_000) {
      await admin.rpc("web3_claim_refund", { p_claim_id: claim.id, p_reason: "expired_before_broadcast" });
    }
    return { confirmations: 0 };
  }
  if (claim.status !== "submitted" || !claim.tx_hash || !chain) return { confirmations: 0 };
  if (claim.network !== chain.networkId || claim.token_address !== chain.tokenAddress.toLowerCase()) {
    return { confirmations: 0 };
  }

  const provider = makeProvider(chain);
  const required = chain.network.confirmations;
  const [receipt, headBlock] = await Promise.all([
    provider.getTransactionReceipt(claim.tx_hash),
    provider.getBlockNumber(),
  ]);

  let receiptObs: null | { status: 0 | 1; blockNumber: number; transferMatches: boolean } = null;
  let txKnown = false;
  let finalizedNonce: number | null = null;

  if (receipt) {
    const token = new ethers.Contract(chain.tokenAddress, ERC20_ABI, provider);
    const decimals = Number(await token.decimals());
    const value = ethers.parseUnits(String(claim.amount), decimals);
    const topicOf = (addr: string) => ethers.zeroPadValue(addr, 32).toLowerCase();
    const transferMatches = receipt.logs.some((log) =>
      log.address.toLowerCase() === claim.token_address &&
      log.topics.length === 3 &&
      log.topics[0] === TRANSFER_TOPIC &&
      log.topics[1].toLowerCase() === topicOf(claim.from_address) &&
      log.topics[2].toLowerCase() === topicOf(claim.to_address) &&
      BigInt(log.data) === value
    );
    receiptObs = { status: receipt.status === 1 ? 1 : 0, blockNumber: receipt.blockNumber, transferMatches };
  } else {
    txKnown = (await provider.getTransaction(claim.tx_hash)) !== null;
    if (!txKnown && claim.from_address) {
      try {
        finalizedNonce = await provider.getTransactionCount(claim.from_address, Math.max(0, headBlock - required));
      } catch (_e) {
        finalizedNonce = null;
      }
    }
  }

  const decision = decideClaim({
    receipt: receiptObs,
    txKnown,
    headBlock,
    finalizedNonce,
    claimNonce: claim.tx_nonce === null ? null : Number(claim.tx_nonce),
    secondsSinceSubmit: (Date.now() - new Date(claim.submitted_at ?? claim.created_at).getTime()) / 1000,
    requiredConfirmations: required,
  });

  if (decision.action === "confirm") {
    await admin.rpc("web3_claim_confirm", { p_claim_id: claim.id, p_block_number: decision.blockNumber });
    return { confirmations: decision.confirmations };
  }
  if (decision.action === "review") {
    console.error("Claim needs review", claim.id, decision.reason);
    await admin.rpc("web3_claim_flag_review", { p_claim_id: claim.id, p_reason: decision.reason });
    return { confirmations: 0 };
  }
  if (decision.action === "refund") {
    if (decision.reason === "dropped_nonce_consumed") {
      // Ask once more: a receipt that appeared in the meantime means the transfer happened.
      const again = await provider.getTransactionReceipt(claim.tx_hash);
      if (again) return { confirmations: 0 };
    }
    await admin.rpc("web3_claim_refund", { p_claim_id: claim.id, p_reason: decision.reason });
    return { confirmations: 0 };
  }
  return { confirmations: decision.confirmations };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseUser = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userError } = await supabaseUser.auth.getUser(authHeader.slice(7));
    if (userError || !userData?.user) return json({ error: "Vui lòng đăng nhập lại" }, 401);
    const userId = userData.user.id;

    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return json({ error: `Yêu cầu không hợp lệ. Số lượng phải là số nguyên từ ${MIN_CLAIM_AMOUNT} đến ${MAX_CLAIM_AMOUNT} CAMLY.` }, 400);
    }
    const body = parsed.data;

    const admin: Admin = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { networkId, network, chain } = loadConfig();

    // ---------- overview ----------
    if (body.action === "overview") {
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const [{ data: claims, error: listError }, { count: todayCount }] = await Promise.all([
        admin.from("web3_claims").select(CLAIM_COLUMNS).eq("user_id", userId)
          .order("created_at", { ascending: false }).limit(50),
        admin.from("web3_claims").select("id", { count: "exact", head: true }).eq("user_id", userId)
          .gte("created_at", dayStart.toISOString()).neq("status", "refunded"),
      ]);
      if (listError) {
        console.error("List error:", listError);
        return json({ error: "Không tải được lịch sử nhận thưởng" }, 500);
      }
      return json({
        config: {
          configured: chain !== null,
          network: networkId,
          network_name: network?.name ?? networkId,
          required_confirmations: network?.confirmations ?? null,
          token_address: chain?.tokenAddress ?? null,
          min_amount: MIN_CLAIM_AMOUNT,
          max_amount: MAX_CLAIM_AMOUNT,
          max_per_day: MAX_CLAIMS_PER_DAY,
          cooldown_seconds: COOLDOWN_SECONDS,
        },
        today_count: todayCount ?? 0,
        claims: (claims ?? []).map((c: Record<string, unknown>) => publicClaim(c)),
      });
    }

    // ---------- status ----------
    if (body.action === "status") {
      const { data: own } = await admin.from("web3_claims").select("id").eq("id", body.claim_id).eq("user_id", userId).maybeSingle();
      if (!own) return json({ error: "Không tìm thấy giao dịch" }, 404);

      let confirmations = 0;
      let verifyFailed = false;
      try {
        ({ confirmations } = await verifyClaim(admin, body.claim_id, chain));
      } catch (e) {
        // Could not reach the chain: the claim stays exactly as it was.
        console.error("Verify error:", e instanceof Error ? e.message : e);
        verifyFailed = true;
      }
      const { data: fresh } = await admin.from("web3_claims").select(CLAIM_COLUMNS).eq("id", body.claim_id).single();
      return json({ claim: publicClaim(fresh, { confirmations }), verify_unavailable: verifyFailed });
    }

    // ---------- claim ----------
    if (!chain) {
      return json({ error: "Tính năng nhận thưởng về ví chưa được kích hoạt. Chưa có giao dịch nào được gửi và số dư của bạn không thay đổi.", code: "not_configured" }, 503);
    }

    const { data: walletRow } = await admin.from("user_wallets").select("wallet_address").eq("user_id", userId).maybeSingle();
    if (!walletRow?.wallet_address || !ethers.isAddress(walletRow.wallet_address)) {
      return json({ error: "Vui lòng kết nối ví hợp lệ trước khi nhận thưởng" }, 400);
    }
    const toAddress = ethers.getAddress(walletRow.wallet_address);

    const wallet = new ethers.Wallet(chain.privateKey);
    const treasury = wallet.address;
    if (toAddress === treasury || toAddress === chain.tokenAddress || toAddress === ethers.ZeroAddress) {
      return json({ error: "Địa chỉ ví nhận không hợp lệ" }, 400);
    }

    const provider = makeProvider(chain);
    const token = new ethers.Contract(chain.tokenAddress, ERC20_ABI, provider);

    // Pre-flight: nothing is debited unless the treasury can really pay.
    let value: bigint;
    let gasLimit: bigint;
    let fees: { gasPrice?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; type: number };
    let data: string;
    try {
      const actualChainId = Number(BigInt(await provider.send("eth_chainId", [])));
      if (actualChainId !== chain.network.chainId) throw new Error(`RPC chain ${actualChainId} != ${chain.network.chainId}`);

      const decimals = Number(await token.decimals());
      value = ethers.parseUnits(String(body.amount), decimals);
      const treasuryTokens: bigint = await token.balanceOf(treasury);
      if (treasuryTokens < value) throw new Error("treasury token balance too low");

      data = token.interface.encodeFunctionData("transfer", [toAddress, value]);
      const estimate = await provider.estimateGas({ from: treasury, to: chain.tokenAddress, data });
      gasLimit = (estimate * 12n) / 10n;

      const feeData = await provider.getFeeData();
      if (!chain.network.legacyGas && feeData.maxFeePerGas && feeData.maxPriorityFeePerGas) {
        fees = { type: 2, maxFeePerGas: feeData.maxFeePerGas, maxPriorityFeePerGas: feeData.maxPriorityFeePerGas };
      } else if (feeData.gasPrice) {
        fees = { type: 0, gasPrice: feeData.gasPrice };
      } else {
        throw new Error("no gas price");
      }
      const maxGasCost = gasLimit * (fees.maxFeePerGas ?? fees.gasPrice ?? 0n);
      if ((await provider.getBalance(treasury)) < maxGasCost) throw new Error("treasury gas balance too low");
    } catch (e) {
      console.error("Pre-flight failed:", e instanceof Error ? e.message : e);
      return json({ error: "Hệ thống trả thưởng tạm thời chưa sẵn sàng. Chưa có giao dịch nào được gửi và số dư của bạn không thay đổi.", code: "treasury_unavailable" }, 503);
    }

    // Reserve: checks every limit and debits the balance atomically.
    const { data: reserve, error: reserveError } = await admin.rpc("web3_claim_reserve", {
      p_user_id: userId,
      p_amount: body.amount,
      p_network: chain.networkId,
      p_chain_id: chain.network.chainId,
      p_token_address: chain.tokenAddress,
      p_to_address: toAddress,
    });
    if (reserveError) {
      console.error("Reserve error:", reserveError);
      return json({ error: "Không thể bắt đầu giao dịch. Số dư của bạn không thay đổi." }, 500);
    }
    if (!reserve?.ok) {
      const mapped = RESERVE_ERRORS[reserve?.code] ?? { status: 400, message: "Không thể nhận thưởng lúc này" };
      return json({ error: mapped.message, code: reserve?.code }, mapped.status);
    }
    const claimId: string = reserve.claim_id;
    const reservedAt = Date.now();

    const refundUnsent = async (reason: string) => {
      const { data: refunded } = await admin.rpc("web3_claim_refund", { p_claim_id: claimId, p_reason: reason });
      return refunded === true;
    };

    // Sign. Nothing has left the server yet.
    let signed: string;
    let txHash: string;
    let nonce: number;
    try {
      nonce = await provider.getTransactionCount(treasury, "pending");
      signed = await wallet.signTransaction({
        to: chain.tokenAddress,
        data,
        value: 0n,
        nonce,
        gasLimit,
        chainId: chain.network.chainId,
        ...fees,
      });
      txHash = ethers.keccak256(signed);
      if (Date.now() - reservedAt > SIGNING_DEADLINE_MS) throw new Error("signing deadline exceeded");
    } catch (e) {
      console.error("Signing failed:", e instanceof Error ? e.message : e);
      await refundUnsent("signing_failed");
      return json({ error: "Không gửi được giao dịch. Chưa có gì được chuyển và CAMLY đã được hoàn lại số dư.", code: "not_sent" }, 502);
    }

    // Store the hash BEFORE broadcasting, so a sent transaction can always be traced.
    const { data: marked, error: markError } = await admin.rpc("web3_claim_mark_submitted", {
      p_claim_id: claimId, p_tx_hash: txHash, p_nonce: nonce, p_from_address: treasury,
    });
    if (markError || marked !== true) {
      console.error("Mark submitted failed:", markError);
      await refundUnsent("record_failed");
      return json({ error: "Không gửi được giao dịch. Chưa có gì được chuyển và CAMLY đã được hoàn lại số dư.", code: "not_sent" }, 502);
    }

    // Broadcast.
    try {
      await provider.broadcastTransaction(signed);
    } catch (e) {
      const code = (e as { code?: string })?.code ?? "";
      const message = e instanceof Error ? e.message : String(e);
      console.error("Broadcast error:", code, message);
      const definiteRejection = ["INSUFFICIENT_FUNDS", "NONCE_EXPIRED", "REPLACEMENT_UNDERPRICED"].includes(code) && !/known/i.test(message);
      if (definiteRejection) {
        let seen = true;
        try {
          seen = (await provider.getTransaction(txHash)) !== null;
        } catch (_e) {
          seen = true;
        }
        if (!seen) {
          await admin.rpc("web3_claim_refund", { p_claim_id: claimId, p_reason: `rejected_by_network:${code}` });
          return json({ error: "Mạng blockchain từ chối giao dịch. Chưa có gì được chuyển và CAMLY đã được hoàn lại số dư.", code: "not_sent" }, 502);
        }
      }
      // Unclear whether the network received it: keep it pending; verification decides later.
    }

    const { data: fresh } = await admin.from("web3_claims").select(CLAIM_COLUMNS).eq("id", claimId).single();
    return json({ claim: publicClaim(fresh, { confirmations: 0 }), new_balance: reserve.new_balance });
  } catch (error) {
    console.error("Claim function error:", error instanceof Error ? error.message : error);
    return json({ error: "Lỗi hệ thống. Vui lòng thử lại sau." }, 500);
  }
});
