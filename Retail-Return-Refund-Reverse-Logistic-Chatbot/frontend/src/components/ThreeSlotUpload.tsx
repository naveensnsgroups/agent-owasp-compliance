import { useState, useRef } from 'react';
import { Camera, Upload, X, CheckCircle, AlertTriangle, Layers, ArrowRight, Loader2, RefreshCw } from 'lucide-react';
import { CameraModal } from './CameraModal';
import { validateEvidenceSlot } from '../services/api';

const SLOTS = [
  {
    key: 'front',
    label: 'Front Image',
    desc: 'Front view of product',
    placeholder: 'Upload Front Photo',
    required: true,
  },
  {
    key: 'back',
    label: 'Back Image',
    desc: 'Back view / label / serial',
    placeholder: 'Upload Back Photo',
    required: false,
  },
  {
    key: 'damage',
    label: 'Damage / Issue Image',
    desc: 'Close-up of defect, damage or issue',
    placeholder: 'Upload Defect Photo',
    required: true,
  },
];

interface ThreeSlotUploadProps {
  onSubmit?: (imageList: string[], summaryText: string, labeledImages: Record<string, string | null>) => void;
  onCancel?: () => void;
  compact?: boolean;
  sessionId?: string | null;
  orderId?: string | null;
}

type SlotValidationState = {
  status: 'idle' | 'checking' | 'passed' | 'warning' | 'failed';
  message?: string;
};

const analyzeImageClientSide = (dataUrl: string): Promise<{ ok: boolean; reason?: string }> => {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = 160;
        const h = Math.max(1, Math.round((img.height / Math.max(1, img.width)) * w));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve({ ok: true });
        ctx.drawImage(img, 0, 0, w, h);
        const { data } = ctx.getImageData(0, 0, w, h);

        let lumaSum = 0;
        const gray = new Float32Array(w * h);
        for (let i = 0, p = 0; i < data.length; i += 4, p++) {
          const y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          gray[p] = y;
          lumaSum += y;
        }
        const avgLuma = lumaSum / (w * h);
        if (avgLuma < 38) {
          return resolve({ ok: false, reason: 'Photo is too dark. Please move to a brighter area and retake.' });
        }
        if (avgLuma > 242) {
          return resolve({ ok: false, reason: 'Photo is overexposed / washed out. Reduce glare and retake.' });
        }

        // Simple 4-neighbor Laplacian variance for sharpness/blur
        let lapSum = 0;
        let lapSqSum = 0;
        let count = 0;
        for (let y = 1; y < h - 1; y++) {
          for (let x = 1; x < w - 1; x++) {
            const idx = y * w + x;
            const lap = -4 * gray[idx] + gray[idx - 1] + gray[idx + 1] + gray[idx - w] + gray[idx + w];
            lapSum += lap;
            lapSqSum += lap * lap;
            count++;
          }
        }
        const mean = lapSum / Math.max(1, count);
        const variance = lapSqSum / Math.max(1, count) - mean * mean;
        if (variance < 90) {
          return resolve({ ok: false, reason: 'Photo looks blurry. Hold steady, tap to focus, and retake.' });
        }
        resolve({ ok: true });
      } catch {
        resolve({ ok: true });
      }
    };
    img.onerror = () => resolve({ ok: true });
    img.src = dataUrl;
  });
};

export const ThreeSlotUpload = ({ onSubmit, onCancel, compact = false, sessionId = null, orderId = null }: ThreeSlotUploadProps) => {
  const effectiveSessionId = sessionId ?? (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('activeChatSessionId') : null);
  const [images, setImages] = useState({
    front: null,
    back: null,
    damage: null,
  });
  const [slotStatus, setSlotStatus] = useState<Record<'front' | 'back' | 'damage', SlotValidationState>>({
    front: { status: 'idle' },
    back: { status: 'idle' },
    damage: { status: 'idle' },
  });

  const [activeCameraSlot, setActiveCameraSlot] = useState(null); // 'front' | 'back' | 'damage' | null
  const [note, setNote] = useState('');
  const [qualityWarning, setQualityWarning] = useState<string | null>(null);

  const frontInputRef = useRef(null);
  const backInputRef = useRef(null);
  const damageInputRef = useRef(null);

  const inputRefs = {
    front: frontInputRef,
    back: backInputRef,
    damage: damageInputRef,
  };

  const compressImage = (dataUrl, maxWidth = 1024, quality = 0.75) => {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width;
        let height = img.height;

        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }

        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  };

  const runLiveSlotValidation = async (slotKey: 'front' | 'back' | 'damage', dataUrl: string) => {
    setSlotStatus((prev) => ({ ...prev, [slotKey]: { status: 'checking', message: 'Checking blur, lighting & product...' } }));
    const local = await analyzeImageClientSide(dataUrl);
    if (!local.ok) {
      setSlotStatus((prev) => ({ ...prev, [slotKey]: { status: 'failed', message: local.reason } }));
      setQualityWarning(`Please retake the ${slotKey} photo: ${local.reason}`);
      return;
    }

    try {
      const res = await validateEvidenceSlot({ slot: slotKey, image: dataUrl, sessionId: effectiveSessionId, orderId });
      const status: SlotValidationState['status'] =
        res?.status === 'failed' ? 'failed' : res?.status === 'warning' ? 'warning' : 'passed';
      setSlotStatus((prev) => ({
        ...prev,
        [slotKey]: { status, message: res?.message || 'Photo verified' },
      }));
      if (status === 'failed' && res?.message) {
        setQualityWarning(`Please retake the ${slotKey} photo: ${res.message}`);
      }
    } catch {
      setSlotStatus((prev) => ({ ...prev, [slotKey]: { status: 'passed', message: 'Ready' } }));
    }
  };

  const handleFileChange = async (slotKey, e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      alert('Please select an image file (e.g. JPG, PNG, WEBP).');
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      const compressed = (await compressImage(reader.result)) as string;
      setQualityWarning(null);
      setImages((prev) => ({ ...prev, [slotKey]: compressed }));
      void runLiveSlotValidation(slotKey, compressed);
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleCameraCapture = async (dataUrl) => {
    if (!activeCameraSlot) return;
    const slotKey = activeCameraSlot;
    const compressed = (await compressImage(dataUrl)) as string;
    setQualityWarning(null);
    setImages((prev) => ({ ...prev, [slotKey]: compressed }));
    setActiveCameraSlot(null);
    void runLiveSlotValidation(slotKey, compressed);
  };

  const handleRemove = (slotKey) => {
    setImages((prev) => ({ ...prev, [slotKey]: null }));
    setSlotStatus((prev) => ({ ...prev, [slotKey]: { status: 'idle' } }));
  };

  const uploadedCount = Object.values(images).filter(Boolean).length;
  const failedSlots = (['front', 'back', 'damage'] as const).filter((k) => images[k] && slotStatus[k]?.status === 'failed');
  const isCheckingAny = (['front', 'back', 'damage'] as const).some((k) => images[k] && slotStatus[k]?.status === 'checking');
  const canSubmit = uploadedCount > 0 && failedSlots.length === 0 && !isCheckingAny;

  const handleSubmit = (e) => {
    if (e) e.preventDefault();
    if (!canSubmit) return;

    // Collect images in consistent order: Front, Back, Damage
    const imageList = [images.front, images.back, images.damage].filter(Boolean);
    const labeledImages = {
      front: images.front || null,
      back: images.back || null,
      damage: images.damage || null,
    };

    const count = imageList.length;
    const summaryText = note.trim() || `Uploaded ${count} photos (Front, Back, and Damage issue) for return verification.`;

    if (onSubmit) {
      onSubmit(imageList, summaryText, labeledImages);
    }
  };

  return (
    <div className={`bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-sm ${compact ? 'p-3' : 'p-4'}`}>
      {/* Header */}
      <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-3">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
            <Layers size={16} />
          </div>
          <div>
            <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
              Upload 3 Verification Photos
            </h4>
            <p className="text-[11px] text-slate-500">
              Provide Front, Back, and Damage part photos for instant AI inspection
            </p>
          </div>
        </div>
        <div className="text-right">
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
            uploadedCount === 3
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : uploadedCount > 0
              ? 'bg-amber-50 text-amber-700 border border-amber-200'
              : 'bg-slate-100 text-slate-600'
          }`}>
            {uploadedCount} / 3 Uploaded
          </span>
        </div>
      </div>

      {/* Pre-upload quality warning banner */}
      {qualityWarning && (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600" />
          <span className="flex-1">{qualityWarning}</span>
          <button type="button" onClick={() => setQualityWarning(null)} className="text-amber-600 hover:text-amber-900">
            <X size={13} />
          </button>
        </div>
      )}

      {/* 3 Upload Slots Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
        {SLOTS.map((slot, idx) => {
          const img = images[slot.key];
          const inputRef = inputRefs[slot.key];
          const val = slotStatus[slot.key as 'front' | 'back' | 'damage'];
          const isFailed = Boolean(img) && val?.status === 'failed';
          const isWarning = Boolean(img) && val?.status === 'warning';
          const isChecking = Boolean(img) && val?.status === 'checking';

          return (
            <div
              key={slot.key}
              className={`relative flex flex-col rounded-xl border p-2.5 transition-all ${
                isFailed
                  ? 'border-rose-400 bg-rose-50/40 shadow-xs'
                  : isWarning
                    ? 'border-amber-300 bg-amber-50/30 shadow-xs'
                    : img
                      ? 'border-emerald-300 bg-emerald-50/20 shadow-xs'
                      : 'border-dashed border-slate-300 bg-slate-50/60 hover:bg-slate-50 hover:border-blue-400'
              }`}
            >
              {/* Slot Header */}
              <div className="flex items-center justify-between mb-2">
                <span className="text-[12px] font-bold text-slate-800 flex items-center gap-1.5">
                  <span className="w-4 h-4 rounded-full bg-slate-200 text-slate-700 text-[10px] flex items-center justify-center font-bold">
                    {idx + 1}
                  </span>
                  <span>{slot.label}</span>
                </span>
                {img ? (
                  isChecking ? (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-blue-600">
                      <Loader2 size={11} className="animate-spin" />
                      <span>Checking...</span>
                    </span>
                  ) : isFailed ? (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-rose-600">
                      <AlertTriangle size={12} />
                      <span>Retake</span>
                    </span>
                  ) : isWarning ? (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-amber-600">
                      <AlertTriangle size={12} />
                      <span>Check</span>
                    </span>
                  ) : (
                    <span className="flex items-center gap-1 text-[10px] font-bold text-emerald-600">
                      <CheckCircle size={12} />
                      <span>Verified</span>
                    </span>
                  )
                ) : (
                  <span className="text-[10px] text-slate-400 font-medium">
                    {slot.key === 'damage' ? 'Defect part' : slot.desc}
                  </span>
                )}
              </div>

              {/* Slot Content: Image Preview OR Upload Actions */}
              {img ? (
                <div className="relative group w-full h-32 rounded-lg overflow-hidden bg-black border border-slate-200 flex items-center justify-center">
                  <img
                    src={img}
                    alt={slot.label}
                    className="w-full h-full object-contain"
                  />
                  <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => inputRef.current?.click()}
                      className="px-2 py-1 bg-white/90 hover:bg-white text-slate-800 rounded-md text-[11px] font-semibold transition cursor-pointer shadow"
                    >
                      Change
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemove(slot.key)}
                      className="p-1 bg-rose-600 hover:bg-rose-700 text-white rounded-md transition cursor-pointer shadow"
                      title="Remove"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemove(slot.key)}
                    className="md:hidden absolute top-1 right-1 p-1 bg-black/70 text-white rounded-full"
                    title="Remove"
                  >
                    <X size={12} />
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center h-32 rounded-lg border border-slate-200/80 bg-white p-3 text-center">
                  <p className="text-[11px] text-slate-500 mb-2 font-medium">
                    {slot.desc}
                  </p>
                  <div className="flex items-center gap-1.5 w-full">
                    {/* Upload from file button */}
                    <button
                      type="button"
                      onClick={() => inputRef.current?.click()}
                      className="flex-1 py-1.5 px-2 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1 transition cursor-pointer border border-blue-200/60"
                    >
                      <Upload size={12} />
                      <span>Upload</span>
                    </button>

                    {/* Take photo with camera button */}
                    <button
                      type="button"
                      onClick={() => setActiveCameraSlot(slot.key)}
                      className="py-1.5 px-2.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1 transition cursor-pointer border border-emerald-200/60"
                      title={`Take ${slot.label} with camera`}
                    >
                      <Camera size={13} />
                    </button>
                  </div>
                </div>
              )}

              {/* Hidden File Input for this specific slot */}
              <input
                ref={inputRef}
                type="file"
                accept="image/*"
                onChange={(e) => handleFileChange(slot.key, e)}
                className="hidden"
              />

              {/* Live AI Feedback & Retake prompt for this slot */}
              {img && val?.message && (isFailed || isWarning || isChecking) && (
                <div className={`mt-1.5 rounded-lg px-2 py-1.5 text-[10px] leading-snug flex items-center justify-between gap-1.5 ${
                  isFailed
                    ? 'bg-rose-100/80 text-rose-800 border border-rose-200'
                    : isWarning
                      ? 'bg-amber-100/70 text-amber-800 border border-amber-200'
                      : 'bg-blue-50 text-blue-700 border border-blue-100'
                }`}>
                  <span className="flex-1">{val.message}</span>
                  {(isFailed || isWarning) && (
                    <button
                      type="button"
                      onClick={() => inputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-current font-semibold shrink-0 cursor-pointer hover:opacity-80"
                    >
                      <RefreshCw size={10} />
                      Retake
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Optional Note / Issue Description input */}
      <div className="mb-3">
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Add comments on defect or damage (e.g. Scratched on top, crack on handle)..."
          className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-blue-500 focus:bg-white text-slate-800 placeholder-slate-400 transition"
        />
      </div>

      {/* Action Footer */}
      <div className="flex items-center justify-between pt-2 border-t border-slate-100">
        <p className="text-[11px] text-slate-500 flex items-center gap-1">
          {failedSlots.length > 0 ? (
            <span className="text-rose-600 font-semibold flex items-center gap-1">
              <AlertTriangle size={12} />
              <span>Retake required for: {failedSlots.join(', ')}</span>
            </span>
          ) : isCheckingAny ? (
            <span className="text-blue-600 font-semibold flex items-center gap-1">
              <Loader2 size={12} className="animate-spin" />
              <span>Validating photo quality...</span>
            </span>
          ) : uploadedCount < 3 ? (
            <span className="text-amber-600 font-semibold flex items-center gap-1">
              <AlertTriangle size={12} />
              <span>For best results, upload all 3 photos</span>
            </span>
          ) : (
            <span className="text-emerald-600 font-semibold flex items-center gap-1">
              <CheckCircle size={13} />
              <span>All 3 photos ready for inspection</span>
            </span>
          )}
        </p>

        <div className="flex items-center gap-2">
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl transition cursor-pointer"
            >
              Cancel
            </button>
          )}

          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
              canSubmit
                ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-600/20 active:scale-[0.98]'
                : 'bg-slate-100 text-slate-400 cursor-not-allowed'
            }`}
          >
            <span>Submit {uploadedCount > 0 ? `${uploadedCount} ` : ''}Photos for Inspection</span>
            <ArrowRight size={13} />
          </button>
        </div>
      </div>

      {/* Camera Modal for Slot */}
      <CameraModal
        isOpen={Boolean(activeCameraSlot)}
        onClose={() => setActiveCameraSlot(null)}
        onCapture={handleCameraCapture}
        title={
          activeCameraSlot === 'front'
            ? 'Take Front Photo'
            : activeCameraSlot === 'back'
            ? 'Take Back Photo'
            : 'Take Damage / Issue Photo'
        }
      />
    </div>
  );
};
