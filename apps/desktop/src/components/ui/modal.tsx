"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { type ReactNode, useRef } from "react";

export function Modal({
  title,
  description,
  onClose,
  children,
  initialFocus,
  className = "max-w-sm",
}: {
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  initialFocus?: React.RefObject<HTMLElement | null>;
  className?: string;
}) {
  const returnFocus = useRef<HTMLElement | null>(null);

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[9999] bg-foreground/30" />
        <Dialog.Content
          {...(description ? {} : { "aria-describedby": undefined })}
          className={`ox-frame fixed left-1/2 top-1/2 z-[10000] max-h-[90dvh] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-xl bg-panel text-foreground ${className}`}
          onOpenAutoFocus={(event) => {
            const active = document.activeElement;
            returnFocus.current = active instanceof HTMLElement ? active : null;
            if (initialFocus?.current) {
              event.preventDefault();
              initialFocus.current.focus();
              if (initialFocus.current instanceof HTMLInputElement) initialFocus.current.select();
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.focus();
          }}
        >
          <header className="border-b border-border px-5 py-4">
            <Dialog.Title className="text-[15px] font-semibold text-foreground-strong">
              {title}
            </Dialog.Title>
          </header>
          {description && (
            <Dialog.Description className="whitespace-pre-line px-5 py-4 text-sm text-muted">
              {description}
            </Dialog.Description>
          )}
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
