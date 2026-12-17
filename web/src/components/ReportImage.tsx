import { useEffect, useRef, useState } from 'react';
import { Camera, ImagePlus } from 'lucide-react';
import { Alert, Button } from './ui';

// Work only with pixels. No original files, metadata or underlying layers leave the tab.
function raster(source: CanvasImageSource, w: number, h: number) {
  if (!w || !h) throw Error();
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1800 / Math.max(w, h));
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const context = canvas.getContext('2d', { alpha: false })!;
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}
async function capture(dialog: HTMLDialogElement) {
  let stream: MediaStream | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    dialog.dataset.capturing = '';
    dialog.style.visibility = 'hidden';
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
      preferCurrentTab: true,
    } as DisplayMediaStreamOptions);
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    if (!dialog.isConnected) throw Error();
    await Promise.race([
      video.play(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(Error()), 5000);
      }),
    ]);
    return raster(video, video.videoWidth, video.videoHeight);
  } finally {
    clearTimeout(timeout);
    stream?.getTracks().forEach(t => t.stop());
    delete dialog.dataset.capturing;
    dialog.style.visibility = '';
  }
}
async function readFile(file: File) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 16000000) throw Error();
  const bitmap = await createImageBitmap(file);
  try {
    return raster(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}
export function ReportImage({
  image,
  change,
  disabled,
}: {
  image: string;
  change: (image: string) => void;
  disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number }>();
  const preview = useRef<HTMLImageElement>(null);
  const current = useRef(0);
  async function load(source: Promise<HTMLCanvasElement>) {
    const seq = ++current.current;
    setBusy(true);
    setError('');
    try {
      const next = (await source).toDataURL('image/png');
      if (seq !== current.current) return;
      if (next.length > 6 * 1024 * 1024) {
        setError('Image too large. Choose a smaller screenshot.');
        return;
      }
      setHistory([]);
      change(next);
    } catch {
      if (seq === current.current)
        setError('Capture cancelled or unavailable. Paste a screenshot or select a PNG, JPEG or WebP under 16 MB.');
    } finally {
      if (seq === current.current) setBusy(false);
    }
  }
  useEffect(() => {
    function paste(event: ClipboardEvent) {
      if (!(event.target instanceof Node) || !input.current?.closest('dialog')?.contains(event.target)) return;
      const file = event.clipboardData?.files[0];
      if (file && !disabled && !image && !busy && file.type.startsWith('image/')) {
        event.preventDefault();
        void load(readFile(file));
      }
    }
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  }, [disabled, image, busy]);
  useEffect(
    () => () => {
      current.current++;
    },
    [],
  );
  function point(e: React.PointerEvent<HTMLImageElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const clamp = (v: number) => Math.max(0, Math.min(1, v));
    return { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) };
  }
  function finish(e: React.PointerEvent<HTMLImageElement>) {
    setBox(undefined);
    if (!box || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const end = point(e),
      img = preview.current!;
    const canvas = raster(img, img.naturalWidth, img.naturalHeight);
    const ctx = canvas.getContext('2d')!;
    const x = Math.floor(Math.min(box.x, end.x) * canvas.width),
      y = Math.floor(Math.min(box.y, end.y) * canvas.height);
    ctx.fillStyle = '#000';
    ctx.fillRect(
      x,
      y,
      Math.ceil(Math.abs(box.x - end.x) * canvas.width) + 1,
      Math.ceil(Math.abs(box.y - end.y) * canvas.height) + 1,
    );
    setHistory(h => [...h.slice(-3), image]);
    change(canvas.toDataURL('image/png'));
  }
  return (
    <div className="space-y-2">
      {!image ? (
        <>
          <div className="flex flex-wrap gap-2">
            {typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (
              <Button
                size="sm"
                disabled={disabled || busy}
                icon={<Camera className="size-4" />}
                onClick={e => load(capture(e.currentTarget.closest('dialog')!))}
              >
                Capture screen
              </Button>
            )}
            <Button
              size="sm"
              disabled={disabled || busy}
              icon={<ImagePlus className="size-4" />}
              onClick={() => input.current?.click()}
            >
              Choose image
            </Button>
            <input
              hidden
              ref={input}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={e => {
                const file = e.target.files?.[0];
                if (file) void load(readFile(file));
                e.target.value = '';
              }}
            />
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Or paste a screenshot. Choose only the tab you want to share.
          </p>
        </>
      ) : (
        <>
          <p className="text-[13px]">Drag over sensitive areas to black them out. Only the flattened PNG will be shared.</p>
          <div className="relative w-fit max-w-full">
            <img
              ref={preview}
              alt="Screenshot to redact"
              draggable={false}
              src={image}
              className="block max-w-full touch-none cursor-crosshair select-none"
              onPointerDown={e => {
                if (disabled || !e.isPrimary) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setBox({ ...point(e), w: 0, h: 0 });
              }}
              onPointerMove={e => {
                if (box && e.currentTarget.hasPointerCapture(e.pointerId)) {
                  const p = point(e);
                  setBox({ ...box, w: p.x - box.x, h: p.y - box.y });
                }
              }}
              onPointerUp={finish}
              onPointerCancel={() => setBox(undefined)}
            />
            {box && (
              <div
                className="pointer-events-none absolute bg-black"
                style={{
                  left: 100 * (box.x + Math.min(box.w, 0)) + '%',
                  top: 100 * (box.y + Math.min(box.h, 0)) + '%',
                  width: 100 * Math.abs(box.w) + '%',
                  height: 100 * Math.abs(box.h) + '%',
                }}
              />
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!history.length || disabled}
              onClick={() => {
                change(history.at(-1)!);
                setHistory(history.slice(0, -1));
              }}
            >
              Undo
            </Button>
            <Button
              size="sm"
              disabled={disabled}
              onClick={() => {
                change('');
                setHistory([]);
              }}
            >
              Remove
            </Button>
            <a
              className="self-center text-xs text-indigo-700 underline dark:text-indigo-300"
              href={image}
              download="screenshot.png"
            >
              Save redacted PNG
            </a>
          </div>
        </>
      )}
      {error && (
        <Alert site="feedback" reportOrigin="core">
          {error}
        </Alert>
      )}
    </div>
  );
}
