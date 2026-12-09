'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, CreditCard, Send } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAuth } from '@/hooks/use-auth';

interface PaymentLinkDialogProps {
  conversationId: string;
  contactId?: string | null;
  onLinkCreated: (url: string) => void;
  children: React.ReactNode;
}

export function PaymentLinkDialog({
  conversationId,
  contactId,
  onLinkCreated,
  children,
}: PaymentLinkDialogProps) {
  const { defaultCurrency } = useAuth();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency || 'USD');
  const [availableProviders, setAvailableProviders] = useState<Array<'stripe' | 'razorpay'>>([]);
  const [provider, setProvider] = useState<'stripe' | 'razorpay' | ''>('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch('/api/payments/create-link')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const providers = Array.isArray(data.availableProviders)
          ? (data.availableProviders as Array<'stripe' | 'razorpay'>)
          : [];
        setAvailableProviders(providers);
        setProvider(data.defaultProvider ?? providers[0] ?? '');
        if (data.defaultCurrency) {
          setCurrency(String(data.defaultCurrency));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  async function handleCreate(sendWhatsapp: boolean) {
    const amountNum = parseFloat(amount);
    if (isNaN(amountNum) || amountNum <= 0) {
      toast.error('Enter a valid amount');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch('/api/payments/create-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: amountNum,
          currency,
          provider: provider || undefined,
          description: description.trim(),
          conversation_id: conversationId,
          contact_id: contactId ?? undefined,
          send_whatsapp: sendWhatsapp,
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || 'Failed to create payment link');
        return;
      }

      if (sendWhatsapp) {
        if (data.whatsappSent) {
          toast.success('Payment button sent via WhatsApp');
          setOpen(false);
          setAmount('');
          setDescription('');
        } else if (data.link?.payment_url) {
          toast.warning(data.whatsappError || 'Could not send interactive button — inserted link instead');
          onLinkCreated(`Here is your payment link for ${description || 'the order'}:\n${data.link.payment_url}`);
          setOpen(false);
          setAmount('');
          setDescription('');
        }
        return;
      }

      if (data.link && data.link.payment_url) {
        onLinkCreated(`Here is your payment link for ${description || 'the order'}:\n${data.link.payment_url}`);
        setOpen(false);
        setAmount('');
        setDescription('');
      } else {
        toast.error('Unexpected response from server');
      }
    } catch {
      toast.error('Network error creating payment link');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={children as React.ReactElement} />
      <DialogContent className="sm:max-w-md bg-card/95 backdrop-blur-md border-border/50">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-foreground">
            <CreditCard className="size-4" />
            Create Payment Link
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            Generate a Stripe or Razorpay payment link and send it in this chat.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-2">
          {availableProviders.length > 1 && (
            <div className="space-y-2">
              <Label htmlFor="payment-provider">Gateway</Label>
              <Select
                value={provider}
                onValueChange={(val) => {
                  if (val === 'stripe' || val === 'razorpay') setProvider(val);
                }}
              >
                <SelectTrigger id="payment-provider">
                  <SelectValue placeholder="Choose gateway" />
                </SelectTrigger>
                <SelectContent>
                  {availableProviders.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p === 'razorpay' ? 'Razorpay' : 'Stripe'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="payment-amount">Amount ({currency})</Label>
            <Input
              id="payment-amount"
              type="number"
              min="1"
              step="any"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="bg-background/50"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="payment-desc">Description</Label>
            <Input
              id="payment-desc"
              placeholder="e.g., Invoice #1024"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="bg-background/50"
            />
          </div>
        </div>
        <DialogFooter className="flex-wrap gap-2">
          <Button variant="outline" onClick={() => setOpen(false)} disabled={loading}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            onClick={() => handleCreate(false)}
            disabled={loading || !amount}
            className="gap-2"
          >
            {loading ? <Loader2 className="size-4 animate-spin" /> : null}
            Insert Link
          </Button>
          <Button onClick={() => handleCreate(true)} disabled={loading || !amount} className="gap-2">
            {loading ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            Send Pay Button
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
