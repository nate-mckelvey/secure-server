/**
 * apps/web/app/account/security/2fa/_components/recovery-codes-modal.tsx
 *
 * S114 Wave 2 — Shared plaintext-show-once recovery-codes modal. Extracted
 * from 3 inline N=3 rule-of-three consumers reached at S113:
 *   - TOTP enroll        (S98) — apps/web/app/account/security/2fa/enroll/_components/enroll-two-factor-form.tsx
 *   - Regenerate confirm (S98) — apps/web/app/account/security/2fa/regenerate-codes/confirm/_components/confirm-regenerate-form.tsx
 *   - Email-OTP enroll   (S113) — apps/web/app/account/security/2fa/email-otp/enroll/_components/enroll-email-otp-form.tsx
 *
 * The 3 inline copies had minor cosmetic drift (heading + description + ack
 * label + done-button label + redirect mechanism). Surfaced as props so each
 * caller customizes its own copy + redirect; the show-once + acknowledgement-
 * gate + copy/download UX is canonical across all callers.
 *
 * Plaintext flow contract (preserved verbatim from S98 codification):
 *   - Codes arrive as in-memory props; never re-fetched.
 *   - copyToClipboard falls back to select-all in the <pre> on older browsers.
 *   - downloadTxt writes a one-shot Blob URL (revoked immediately).
 *   - Acknowledgement checkbox gates the done button; clicking the done button
 *     fires the caller-controlled onDone() (router.push OR window.location.href
 *     OR any other redirect mechanism per caller).
 */

'use client';

import { useRef, useState } from 'react';
import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

export interface RecoveryCodesModalProps {
  /** Plaintext recovery codes to display. Show-once; never re-fetched. */
  codes: string[];
  /** Modal heading. e.g. "Save these recovery codes" or "New recovery codes". */
  heading: string;
  /** Muted-text description below the heading. Caller-controlled copy. */
  description: string;
  /** Checkbox label gating the done button. e.g. "I've saved my recovery codes…". */
  acknowledgementLabel: string;
  /** Done-button label. e.g. "I've saved them — finish setup" or "Done". */
  doneButtonLabel: string;
  /**
   * Click handler for the done button. Caller-controlled redirect mechanism
   * (router.push vs window.location.href etc.). The modal does NOT navigate.
   */
  onDone: () => void;
}

export function RecoveryCodesModal({
  codes,
  heading,
  description,
  acknowledgementLabel,
  doneButtonLabel,
  onDone,
}: RecoveryCodesModalProps) {
  const [acknowledged, setAcknowledged] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  const copyToClipboard = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
    } catch {
      // Older browsers — best-effort fallback: select-all in the <pre>.
      const node = preRef.current;
      if (node) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    }
  };

  const downloadTxt = () => {
    const blob = new Blob(
      [
        `Client Portal 2FA recovery codes\n`,
        `Generated ${new Date().toISOString()}\n`,
        `Each code works ONCE. Keep this file in a password manager.\n\n`,
        codes.map((c, i) => `${(i + 1).toString().padStart(2, '0')}. ${c}\n`).join(''),
      ],
      { type: 'text/plain' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `recovery-codes-${Date.now()}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <Card>
      <CardHeader>
        <Heading level={3} size={5}>
          {heading}
        </Heading>
        <Text variant="muted">{description}</Text>
      </CardHeader>
      <CardContent>
        <Stack gap={4}>
          <pre
            ref={preRef}
            className="overflow-x-auto rounded-md border bg-muted/30 px-4 py-3 text-base font-mono leading-relaxed"
          >
            {codes.map((c) => c).join('\n')}
          </pre>

          <Stack gap={2} direction="row">
            <Button type="button" variant="secondary" onClick={copyToClipboard}>
              Copy to clipboard
            </Button>
            <Button type="button" variant="secondary" onClick={downloadTxt}>
              Download .txt
            </Button>
          </Stack>

          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="mt-1 h-4 w-4"
            />
            <Text>{acknowledgementLabel}</Text>
          </label>

          <Button
            type="button"
            variant="primary"
            size="lg"
            disabled={!acknowledged}
            onClick={onDone}
          >
            {doneButtonLabel}
          </Button>
        </Stack>
      </CardContent>
    </Card>
  );
}
