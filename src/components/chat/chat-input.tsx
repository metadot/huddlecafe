"use client";

import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { Send, Loader2, ImagePlus, X, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CHAT_IMAGE_ACCEPT, CHAT_IMAGES_PER_MESSAGE, pastedImages } from "@/lib/chat-image-upload";
import { insertAtCaret } from "@/lib/emoji";
import { EmojiPicker } from "./emoji-picker";
import type { DraftImage } from "./chat-panel";
import { cn } from "@/lib/utils";

interface ChatInputProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  recipient: string;
  pending?: boolean;
  disabled?: boolean;
  images?: DraftImage[];
  /** Why the last pasted or dropped files were not all taken. */
  notice?: string;
  onAddImages?: (files: File[]) => void;
  onRemoveImage?: (key: string) => void;
  /**
   * Called once, when the field first takes typing (it is disabled while
   * history loads), with what had focus as the chat opened.
   */
  onReady?: (field: HTMLTextAreaElement, openedFrom: Element | null) => void;
}

export function ChatInput({ value, onChange, onSend, recipient, pending = false, disabled = false,
  images = [], notice, onAddImages, onRemoveImage, onReady }: ChatInputProps) {
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // Where an inserted emoji leaves the caret, applied once the new draft renders.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.max(40, Math.min(node.scrollHeight, 150))}px`;
    if (pendingCaret.current !== null) {
      node.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [value]);
  const openedFrom = useRef<Element | null | undefined>(undefined);
  const announced = useRef(false);
  useEffect(() => {
    if (openedFrom.current === undefined) openedFrom.current = document.activeElement;
    if (disabled || announced.current || !input.current) return;
    announced.current = true;
    onReady?.(input.current, openedFrom.current);
  }, [disabled, onReady]);
  const insertEmoji = (char: string) => {
    const node = input.current;
    const result = insertAtCaret(value, node?.selectionStart ?? value.length, node?.selectionEnd ?? value.length, char);
    if (!result) return;
    pendingCaret.current = result.caret;
    onChange(result.value);
    node?.focus();
  };
  const nearLimit = value.length > 3600;
  const uploading = images.some((image) => image.status === "uploading");
  const broken = images.some((image) => image.status === "failed");
  // A picture on its own is a message; so is text. Nothing is sent half-uploaded.
  const ready = (value.trim().length > 0 || images.length > 0) && !uploading && !broken;
  const canSend = !disabled && !pending && ready;
  const full = images.length >= CHAT_IMAGES_PER_MESSAGE;

  return (
    <form className="chat-composer shrink-0 border-t border-line bg-surface p-2.5" onSubmit={(event) => {
      event.preventDefault();
      if (!canSend) return;
      onSend();
      // A click on Send leaves focus on the button; hand it back so the next message
      // can be typed straight away.
      input.current?.focus();
    }}>
      {/* The thread header names the recipient on screen; this repeats it for
          screen readers, which read the field's label, not the header. */}
      <label htmlFor={id} className="sr-only">{recipient}</label>
      {/* Above the field rather than in the help line, which narrow screens hide. */}
      <p role="status" className="px-1 pb-1.5 text-[12px] leading-4 text-ask empty:hidden">
        {notice ?? (broken ? "Remove the images that could not be uploaded, then send." : "")}
      </p>
      <div className="chat-composer-field rounded-panel border bg-raised p-1.5 transition-colors focus-within:border-accent-text/60 focus-within:ring-2 focus-within:ring-accent-text/25">
        {images.length ? <ul aria-label="Images to send" className="flex flex-wrap gap-1.5 px-1 pb-1.5 pt-1">
          {images.map((image, index) => <li key={image.key} className="relative">
            {/* A local preview of a file still on this machine; next/image has nothing to optimise. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={image.preview} alt={`Image ${index + 1}`}
              className={cn("h-16 w-16 rounded-row border border-line object-cover", image.status !== "ready" && "opacity-60")} />
            {image.status === "uploading" ? <span role="status" className="absolute inset-0 flex items-center justify-center">
              <Loader2 aria-hidden className="h-4 w-4 animate-spin text-ink motion-reduce:animate-none" /><span className="sr-only">Uploading image {index + 1}</span>
            </span> : null}
            {image.status === "failed" ? <span title={image.error} /* design-allow: a scrim over a failed image thumbnail, not a background for text */
              className="absolute inset-0 flex items-center justify-center rounded-row bg-shut/30">
              <AlertCircle aria-hidden className="h-4 w-4 text-ink" /><span className="sr-only">Image {index + 1} could not be uploaded. {image.error}</span>
            </span> : null}
            <button type="button" disabled={pending} onClick={() => onRemoveImage?.(image.key)} aria-label={`Remove image ${index + 1}`}
              className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-xs border border-line bg-raised text-ink-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-accent-text disabled:opacity-50">
              <X aria-hidden className="h-3 w-3" />
            </button>
          </li>)}
        </ul> : null}
        <div className="flex items-end gap-1.5">
          {onAddImages ? <>
            <input ref={picker} type="file" accept={CHAT_IMAGE_ACCEPT} multiple hidden tabIndex={-1}
              onChange={(event) => { onAddImages([...(event.target.files ?? [])]); event.target.value = ""; }} />
            <Button type="button" variant="ghost" size="icon" disabled={disabled || pending || full}
              aria-label={full ? `Up to ${CHAT_IMAGES_PER_MESSAGE} images per message` : "Attach images"}
              title={full ? `Up to ${CHAT_IMAGES_PER_MESSAGE} images per message` : "Attach images, or paste or drop them"}
              onClick={() => picker.current?.click()}
              className="h-9 w-9 shrink-0 rounded-row text-ink-3 hover:bg-raised-hover hover:text-ink">
              <ImagePlus aria-hidden className="h-4 w-4" />
            </Button>
          </> : null}
          <textarea id={id} ref={input} value={value} maxLength={4000} rows={1}
            // Read-only, not disabled, while a send is pending: a disabled field drops focus
            // to the page, and the next keystroke would go nowhere.
            onChange={(event) => onChange(event.target.value)} disabled={disabled} readOnly={pending}
            aria-describedby={`${id}-help`} placeholder={images.length ? "Add a message…" : "Write a message…"}
            onPaste={(event) => {
              if (!onAddImages) return;
              const files = pastedImages(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              onAddImages(files);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                if (canSend) onSend();
              }
            }}
            className="chat-textarea min-h-10 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 text-[14px] leading-6 text-ink placeholder:text-ink-3 focus:outline-none disabled:cursor-wait read-only:cursor-wait" />
          <EmojiPicker disabled={disabled || pending} onInsertEmoji={insertEmoji} />
          <Button type="submit" size="icon" disabled={!canSend}
            aria-label={pending ? "Sending message" : uploading ? "Waiting for images to upload" : "Send message"}
            className="h-9 w-9 shrink-0 rounded-row bg-accent text-accent-ink transition-colors hover:bg-accent-hover disabled:bg-raised disabled:text-ink-3 disabled:opacity-100">
            {pending || uploading ? <Loader2 aria-hidden className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Send aria-hidden className="h-4 w-4" />}
          </Button>
        </div>
      </div>
      <div id={`${id}-help`} className="chat-composer-help mt-1.5 flex items-center justify-between gap-2 px-1 text-[11px] leading-4 text-ink-3">
        <span><kbd className="font-sans font-medium text-ink-2">Enter</kbd> to send · <kbd className="font-sans font-medium text-ink-2">Shift</kbd> + <kbd className="font-sans font-medium text-ink-2">Enter</kbd> for a new line</span>
        <span className={`shrink-0 tabular-nums ${nearLimit ? "font-medium text-ask" : ""}`}>{value.length}/4,000</span>
      </div>
    </form>
  );
}
