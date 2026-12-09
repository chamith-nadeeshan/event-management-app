"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { completeUpload, getUploadStatus, reserveUpload } from "./upload-actions";

// Same limits as lib/media.ts; the server checks again.
const ACCEPT = "image/jpeg,image/png";
const MAX_BYTES = 20 * 1024 * 1024;
const PARALLEL = 2;

type Item = {
  id: number;
  file: File;
  preview: string;
  state: "queued" | "uploading" | "processing" | "done" | "error";
  progress: number; // 0..1 while uploading
  error?: string;
  final?: boolean; // retrying won't help
  mediaId?: string; // reservation, reused on retry
  slow?: boolean; // still processing after the polling window
};

/** Waits between status checks: quick at first, then every 3 s. */
const POLL_DELAYS_MS = [1000, 1500, 2000, 2500];
const POLL_STEADY_MS = 3000;
const POLL_FOR_MS = 3 * 60 * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** PUT with upload progress (fetch can't report it). */
function put(url: string, file: File, onProgress: (p: number) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", file.type);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => resolve(false);
    xhr.ontimeout = () => resolve(false);
    xhr.send(file);
  });
}

export function Uploader({ code, remaining }: { code: string; remaining: number }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const nextId = useRef(0);
  const active = useRef(0);
  const queue = useRef<Item[]>([]);

  const update = (id: number, patch: Partial<Item>) =>
    setItems((all) => all.map((it) => (it.id === id ? { ...it, ...patch } : it)));

  async function upload(item: Item) {
    update(item.id, { state: "uploading", progress: 0, error: undefined });
    const reserved = await reserveUpload(code, {
      type: item.file.type,
      size: item.file.size,
      retryId: item.mediaId,
    });
    if (!reserved.ok) {
      update(item.id, { state: "error", error: reserved.error, final: reserved.final });
      return;
    }
    item.mediaId = reserved.mediaId;
    update(item.id, { mediaId: reserved.mediaId });

    const sent = await put(reserved.uploadUrl, item.file, (progress) => update(item.id, { progress }));
    if (!sent) {
      update(item.id, { state: "error", error: "Upload interrupted. Check your connection." });
      return;
    }

    update(item.id, { state: "processing", progress: 1, slow: false });
    const done = await completeUpload(code, reserved.mediaId);
    if (!done.ok) {
      update(item.id, { state: "error", error: done.error, final: done.final });
      return;
    }
    // The server processes it in the background; follow along without
    // holding an upload slot, so the next file starts now.
    void follow(item.id, reserved.mediaId);
  }

  async function follow(id: number, mediaId: string) {
    const start = Date.now();
    for (let i = 0; Date.now() - start < POLL_FOR_MS; i++) {
      await sleep(POLL_DELAYS_MS[i] ?? POLL_STEADY_MS);
      const status = await getUploadStatus(code, mediaId).catch(() => null);
      if (!status) continue; // network blip: keep checking
      if (!status.ok) {
        update(id, { state: "error", error: status.error, final: status.final ?? true });
        return;
      }
      if (status.state === "ready") {
        update(id, { state: "done" });
        router.refresh(); // show it in "Your photos" and update the count
        return;
      }
    }
    update(id, { slow: true });
  }

  function pump() {
    while (active.current < PARALLEL && queue.current.length > 0) {
      const item = queue.current.shift()!;
      active.current++;
      void upload(item).finally(() => {
        active.current--;
        pump();
      });
    }
  }

  function enqueue(list: Item[]) {
    queue.current.push(...list);
    pump();
  }

  function onPick(files: FileList | null) {
    if (!files?.length) return;
    const pending = items.filter((it) => it.state !== "done" && !(it.state === "error" && it.final)).length;
    const room = Math.max(0, remaining - pending);
    const picked = Array.from(files);
    const added: Item[] = picked.map((file, i) => {
      const base = {
        id: nextId.current++,
        file,
        preview: URL.createObjectURL(file),
        progress: 0,
      };
      if (!ACCEPT.split(",").includes(file.type)) {
        return { ...base, state: "error", error: "Only JPEG and PNG photos are supported.", final: true };
      }
      if (file.size > MAX_BYTES) {
        return { ...base, state: "error", error: "This photo is over 20 MB.", final: true };
      }
      if (i >= room) {
        return { ...base, state: "error", error: "Over your photo allowance.", final: true };
      }
      return { ...base, state: "queued" };
    });
    setItems((all) => [...added, ...all]);
    enqueue(added.filter((it) => it.state === "queued"));
    if (input.current) input.current.value = "";
  }

  // Only sending needs the page; processing carries on without it.
  const busy = items.some((it) => it.state === "queued" || it.state === "uploading");

  return (
    <div className="space-y-4">
      <label
        className={`flex w-full cursor-pointer items-center justify-center rounded-lg bg-brand px-4 py-3 text-sm font-semibold text-white transition hover:bg-brand-hover dark:text-background ${
          remaining <= 0 ? "pointer-events-none opacity-60" : ""
        }`}
      >
        <input
          ref={input}
          type="file"
          // JPEG/PNG only: iPhones then convert HEIC photos to JPEG when picked.
          accept={ACCEPT}
          multiple
          disabled={remaining <= 0}
          className="sr-only"
          onChange={(e) => onPick(e.target.files)}
        />
        {remaining <= 0 ? "No photos left" : "Add photos"}
      </label>
      <p className="text-center text-xs text-muted">
        Take a photo or choose from your gallery. JPEG or PNG, up to 20 MB each.
        {busy ? " Keep this page open until uploads finish." : ""}
      </p>

      {items.length > 0 ? (
        <ul className="space-y-2" aria-label="Uploads">
          {items.map((it) => (
            <li key={it.id} className="flex items-center gap-3 rounded-xl border border-border bg-surface p-2">
              {/* eslint-disable-next-line @next/next/no-img-element -- local blob preview */}
              <img src={it.preview} alt="" className="size-12 shrink-0 rounded-lg object-cover" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">{it.file.name}</p>
                {it.state === "uploading" ? (
                  <div
                    role="progressbar"
                    aria-label={`Uploading ${it.file.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(it.progress * 100)}
                    className="mt-1 h-1.5 overflow-hidden rounded bg-border"
                  >
                    <div className="h-full bg-brand transition-all" style={{ width: `${it.progress * 100}%` }} />
                  </div>
                ) : (
                  <p
                    className={`text-xs ${it.state === "error" ? "text-danger" : "text-muted"}`}
                    role={it.state === "error" ? "alert" : undefined}
                  >
                    {it.state === "queued" && "Waiting…"}
                    {it.state === "processing" &&
                      (it.slow ? "Still processing. It will appear in Your photos soon." : "Finishing…")}
                    {it.state === "done" && "Added ✓"}
                    {it.state === "error" && it.error}
                  </p>
                )}
              </div>
              {it.state === "error" && !it.final ? (
                <button
                  type="button"
                  onClick={() => {
                    update(it.id, { state: "queued", error: undefined });
                    enqueue([it]);
                  }}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-brand-soft"
                >
                  Retry
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
