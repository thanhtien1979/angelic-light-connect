import { useState, useEffect, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ArrowRight, CheckCircle2, Loader2, ExternalLink, AlertCircle, Coins, Clock, RotateCcw } from "lucide-react";
import type { Web3Claim, Web3ClaimConfig } from "@/hooks/useWeb3Rewards";

interface Web3ClaimModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  walletAddress: string;
  claimableBalance: number;
  config: Web3ClaimConfig;
  /** Live list of the user's claims; the modal follows the one it started. */
  claims: Web3Claim[];
  onClaim: (amount: number) => Promise<Web3Claim | null>;
}

export function Web3ClaimModal({
  open,
  onOpenChange,
  walletAddress,
  claimableBalance,
  config,
  claims,
  onClaim,
}: Web3ClaimModalProps) {
  const minClaim = config.min_amount;
  const [step, setStep] = useState<"input" | "confirm" | "tracking">("input");
  const [amount, setAmount] = useState("");
  const [countdown, setCountdown] = useState(3);
  const [isConfirming, setIsConfirming] = useState(false);
  const [started, setStarted] = useState<Web3Claim | null>(null);

  // Reset on open
  useEffect(() => {
    if (open) {
      setStep("input");
      setAmount("");
      setCountdown(3);
      setStarted(null);
    }
  }, [open]);

  // Countdown timer
  useEffect(() => {
    if (step !== "confirm") return;
    if (countdown <= 0) return;

    const timer = setInterval(() => {
      setCountdown((prev) => prev - 1);
    }, 1000);

    return () => clearInterval(timer);
  }, [step, countdown]);

  const parsedAmount = /^\d+$/.test(amount.trim()) ? parseInt(amount, 10) : 0;
  const maxClaim = Math.min(claimableBalance, config.max_amount);
  const isValidAmount = parsedAmount >= minClaim && parsedAmount <= maxClaim;

  // Always show the latest verified state of the claim this modal started.
  const claim = started ? claims.find((c) => c.id === started.id) ?? started : null;

  const handleProceed = useCallback(() => {
    if (!isValidAmount) return;
    setStep("confirm");
    setCountdown(3);
  }, [isValidAmount]);

  const handleConfirm = useCallback(async () => {
    if (countdown > 0 || isConfirming) return;
    setIsConfirming(true);
    const res = await onClaim(parsedAmount);
    setIsConfirming(false);

    if (res) {
      setStarted(res);
      setStep("tracking");
    }
  }, [countdown, isConfirming, onClaim, parsedAmount]);

  const setMax = useCallback(() => {
    setAmount(String(maxClaim));
  }, [maxClaim]);

  const title =
    step !== "tracking" || !claim
      ? "Nhận CAMLY về ví"
      : claim.status === "confirmed"
        ? "Đã xác nhận trên blockchain"
        : claim.status === "refunded"
          ? "Giao dịch không thành công"
          : claim.status === "needs_review"
            ? "Giao dịch đang được kiểm tra"
            : "Đang chờ blockchain xác nhận";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px] bg-card/95 backdrop-blur-xl border-primary/30">
        <DialogHeader>
          <DialogTitle className="font-serif text-xl flex items-center gap-2">
            <Coins className="w-5 h-5 text-primary" />
            {title}
          </DialogTitle>
          <DialogDescription>
            {step === "input" && "Chuyển Camly Coin từ số dư trong ứng dụng về ví blockchain của bạn"}
            {step === "confirm" && "Kiểm tra kỹ trước khi gửi. Giao dịch blockchain không thể hoàn tác."}
            {step === "tracking" && "Trạng thái được kiểm tra trực tiếp trên blockchain"}
          </DialogDescription>
        </DialogHeader>

        <AnimatePresence mode="wait">
          {/* Step 1: Input */}
          {step === "input" && (
            <motion.div
              key="input"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-4 py-2"
            >
              <div className="space-y-2">
                <Label htmlFor="claim-amount">Số lượng CAMLY</Label>
                <div className="relative">
                  <Input
                    id="claim-amount"
                    type="number"
                    inputMode="numeric"
                    step={1}
                    placeholder={`Tối thiểu ${minClaim}`}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    min={minClaim}
                    max={maxClaim}
                    className="pr-16"
                  />
                  <button
                    type="button"
                    onClick={setMax}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-xs font-medium text-primary hover:text-primary/80 transition-colors px-2 py-1 rounded bg-primary/10"
                  >
                    MAX
                  </button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Số dư hiện có: <span className="font-medium text-foreground">{claimableBalance.toLocaleString("vi-VN")}</span> CAMLY
                </p>
              </div>

              <div className="p-3 rounded-lg bg-muted/30 border border-border/30 space-y-2">
                <div>
                  <p className="text-xs text-muted-foreground">Mạng blockchain</p>
                  <p className="text-sm font-medium text-foreground">{config.network_name}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Ví nhận</p>
                  <p className="text-sm font-mono break-all text-foreground">{walletAddress}</p>
                </div>
              </div>

              <Button onClick={handleProceed} disabled={!isValidAmount} className="w-full">
                Tiếp tục
                <ArrowRight className="w-4 h-4 ml-1" />
              </Button>

              {amount !== "" && !isValidAmount && (
                <p className="text-xs text-destructive flex items-center gap-1">
                  <AlertCircle className="w-3 h-3" />
                  {parsedAmount < minClaim
                    ? `Nhập số nguyên, tối thiểu ${minClaim} CAMLY`
                    : parsedAmount > claimableBalance
                      ? "Vượt quá số dư hiện có"
                      : `Tối đa ${config.max_amount.toLocaleString("vi-VN")} CAMLY mỗi lần`}
                </p>
              )}
            </motion.div>
          )}

          {/* Step 2: Confirm */}
          {step === "confirm" && (
            <motion.div
              key="confirm"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-4 py-2"
            >
              <div className="p-4 rounded-xl bg-primary/5 border border-primary/20 space-y-3">
                <div className="flex justify-between items-center">
                  <span className="text-sm text-muted-foreground">Số lượng</span>
                  <span className="text-lg font-bold text-foreground">{parsedAmount.toLocaleString("vi-VN")} CAMLY</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-sm text-muted-foreground">Mạng</span>
                  <span className="text-sm font-medium">{config.network_name}</span>
                </div>
                <div className="flex justify-between items-start">
                  <span className="text-sm text-muted-foreground">Ví nhận</span>
                  <span className="text-xs font-mono text-right max-w-[200px] break-all">{walletAddress}</span>
                </div>
              </div>

              <div className="flex gap-3">
                <Button
                  variant="outline"
                  onClick={() => setStep("input")}
                  className="flex-1"
                  disabled={isConfirming}
                >
                  Quay lại
                </Button>
                <Button
                  onClick={handleConfirm}
                  disabled={countdown > 0 || isConfirming}
                  className="flex-1"
                >
                  {isConfirming ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin mr-1" />
                      Đang gửi...
                    </>
                  ) : countdown > 0 ? (
                    `Xác nhận (${countdown}s)`
                  ) : (
                    "Gửi giao dịch"
                  )}
                </Button>
              </div>
            </motion.div>
          )}

          {/* Step 3: Tracking the real transaction */}
          {step === "tracking" && claim && (
            <motion.div
              key="tracking"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="space-y-4 py-2 text-center"
              data-testid="claim-tracking"
              data-status={claim.status}
            >
              <div
                className={`w-16 h-16 rounded-full flex items-center justify-center mx-auto ${
                  claim.status === "confirmed"
                    ? "bg-emerald-500/20"
                    : claim.status === "refunded"
                      ? "bg-destructive/15"
                      : "bg-primary/15"
                }`}
              >
                {claim.status === "confirmed" && <CheckCircle2 className="w-8 h-8 text-emerald-500" />}
                {claim.status === "refunded" && <RotateCcw className="w-8 h-8 text-destructive" />}
                {claim.status === "needs_review" && <Clock className="w-8 h-8 text-primary" />}
                {(claim.status === "submitted" || claim.status === "reserved") && (
                  <Loader2 className="w-8 h-8 text-primary animate-spin" />
                )}
              </div>

              <div>
                <p className="text-2xl font-bold text-foreground">
                  {claim.amount.toLocaleString("vi-VN")} CAMLY
                </p>
                <p className="text-sm text-muted-foreground mt-1">
                  {claim.status === "confirmed" && "đã được chuyển vào ví của bạn và blockchain đã xác nhận."}
                  {claim.status === "refunded" && "không được chuyển. Số CAMLY này đã được hoàn lại vào số dư của bạn."}
                  {claim.status === "needs_review" && "đang được kiểm tra thủ công. Số dư sẽ được xử lý sau khi kiểm tra xong."}
                  {(claim.status === "submitted" || claim.status === "reserved") &&
                    "đã được gửi lên blockchain. Giao dịch chỉ được tính là thành công khi blockchain xác nhận."}
                </p>
              </div>

              <div className="p-3 rounded-lg bg-muted/30 border border-border/30 space-y-2 text-left">
                {claim.tx_hash && (
                  <div className="flex justify-between text-xs gap-3">
                    <span className="text-muted-foreground">Mã giao dịch</span>
                    <span className="font-mono">{claim.tx_hash.slice(0, 10)}...{claim.tx_hash.slice(-8)}</span>
                  </div>
                )}
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Mạng</span>
                  <span>{claim.network_name}</span>
                </div>
                {claim.status === "submitted" && claim.required_confirmations && (
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Số xác nhận</span>
                    <span>{Math.min(claim.confirmations ?? 0, claim.required_confirmations)}/{claim.required_confirmations}</span>
                  </div>
                )}
              </div>

              {claim.explorer_url && (
                <a
                  href={claim.explorer_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
                >
                  Xem giao dịch trên blockchain
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}

              {(claim.status === "submitted" || claim.status === "reserved") && (
                <p className="text-xs text-muted-foreground">
                  Bạn có thể đóng cửa sổ này. Trạng thái tiếp tục được cập nhật trong Lịch sử nhận thưởng.
                </p>
              )}

              <Button onClick={() => onOpenChange(false)} className="w-full">
                Đóng
              </Button>
            </motion.div>
          )}
        </AnimatePresence>
      </DialogContent>
    </Dialog>
  );
}

export default Web3ClaimModal;
