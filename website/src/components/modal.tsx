"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

export function Modal({ className, heading, children, onDismiss }: {
  className: string;
  heading: string;
  children: ReactNode;
  onDismiss: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = modal.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={modal} className={className} aria-labelledby={heading} onCancel={(event) => {
      event.preventDefault();
      onDismiss();
    }}>
      {children}
    </dialog>
  );
}
