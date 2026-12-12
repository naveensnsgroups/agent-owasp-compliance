import { useState, useRef, useEffect } from 'react';
import { SendHorizontal, Camera, Image as ImageIcon, X, Layers, Mic, MicOff } from 'lucide-react';
import { CameraModal } from './CameraModal';
import { ThreeSlotUpload } from './ThreeSlotUpload';

export const ChatInput = ({ 
  onSendMessage, 
  isLoading, 
  isBlocked,
}) => {
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState([]); // array of up to 3 base64 strings
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [showThreeSlotUpload, setShowThreeSlotUpload] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const recognitionRef = useRef<any>(null);
  const speechSupported =
    typeof window !== 'undefined' &&
    Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {}
    };
  }, []);

  const toggleVoiceInput = () => {
    if (isLoading || isBlocked) return;
    if (!speechSupported) {
      alert('Voice input is not supported in this browser. Please use Chrome or Edge.');
      return;
    }
    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {}
      setIsListening(false);
      return;
    }

    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    const recognition = new SpeechRec();
    recognition.lang = 'en-US';
    recognition.interimResults = false;
    recognition.continuous = false;

    recognition.onresult = (event: any) => {
      const transcript = Array.from(event.results || [])
        .map((r: any) => r?.[0]?.transcript || '')
        .join(' ')
        .trim();
      if (transcript) {
        setText((prev) => {
          const joined = prev ? `${prev.trimEnd()} ${transcript}` : transcript;
          return joined.slice(0, 2000);
        });
      }
    };
    recognition.onerror = () => {
      setIsListening(false);
    };
    recognition.onend = () => {
      setIsListening(false);
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
      setIsListening(true);
    } catch {
      setIsListening(false);
    }
  };

  // Auto-open the 3-slot upload panel whenever the AI is waiting for a photo
  // NOTE: ThreeSlotUpload is already shown inline in the AI chat bubble (ChatMessage.jsx)
  // so we do NOT auto-open here to avoid showing it twice.

  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);

  // Auto-resize textarea height to fit content (up to max height)
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
  }, [text]);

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

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFiles = Array.from(e.target.files || []) as File[];
    if (rawFiles.length === 0) return;

    const imageFiles = rawFiles.filter((f) => f.type.startsWith('image/'));
    if (imageFiles.length === 0) {
      alert('Please select valid image files (e.g. JPG, PNG, WEBP).');
      return;
    }

    const remainingSlots = 3 - attachments.length;
    if (remainingSlots <= 0) {
      alert('You can upload a maximum of 3 photos (e.g. Front, Back, and Damaged part).');
      e.target.value = '';
      return;
    }

    const filesToProcess = imageFiles.slice(0, remainingSlots);
    if (imageFiles.length > remainingSlots) {
      alert(`Maximum 3 photos allowed. Added the first ${remainingSlots} photo(s).`);
    }

    const readAndCompress = (file) =>
      new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = async () => {
          const compressed = await compressImage(reader.result);
          resolve(compressed);
        };
        reader.readAsDataURL(file);
      });

    const newCompressed = (await Promise.all(filesToProcess.map(readAndCompress))) as string[];
    if (newCompressed.length > 0) {
      setAttachments((prev) => [...prev, ...newCompressed].slice(0, 3));
    }

    // Reset input value
    e.target.value = '';
  };

  const handleCameraCapture = async (dataUrl) => {
    if (attachments.length >= 3) {
      alert('Maximum 3 photos reached. Please remove a photo before taking another.');
      return;
    }
    const compressed = (await compressImage(dataUrl)) as string;
    setAttachments((prev) => [...prev, compressed].slice(0, 3));
  };

  const removeAttachment = (indexToRemove) => {
    setAttachments((prev) => prev.filter((_, idx) => idx !== indexToRemove));
  };

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();

    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || isLoading || isBlocked) return;

    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {}
      setIsListening(false);
    }

    // Send message text and photo attachment(s)
    const fallbackText = attachments.length > 1 ? `Uploaded ${attachments.length} photos` : 'Uploaded photo';
    onSendMessage(trimmed || fallbackText, attachments.length > 0 ? attachments : null);
    setText('');
    setAttachments([]);

    // Refocus textarea after sending
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
    }, 50);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const getPlaceholder = () => {
    if (isListening) return 'Listening... Speak now';
    if (isLoading) return 'Please wait for AI response...';
    if (isBlocked) return 'Please choose an option above to continue...';
    if (attachments.length > 0) return `Add a description for your ${attachments.length} photo(s) (optional)...`;
    return 'Ask a question (e.g. Order ID, Returns policy)...';
  };

  const canSubmit = (text.trim().length > 0 || attachments.length > 0) && !isLoading && !isBlocked;

  return (
    <>
      <form onSubmit={handleSubmit} className="p-4 bg-transparent flex flex-col shrink-0">
        <div className="w-full max-w-3xl mx-auto flex flex-col gap-1.5">
          {/* Three-Slot Dedicated Upload Panel (Front, Back, Damage) */}
          {showThreeSlotUpload && (
            <div className="mb-2 animate-fade-in-up">
              <ThreeSlotUpload
                onSubmit={(imageList, summaryText, labeledImages) => {
                  setShowThreeSlotUpload(false);
                  onSendMessage(summaryText, imageList, null, labeledImages);
                }}
                onCancel={() => setShowThreeSlotUpload(false)}
              />
            </div>
          )}

          {/* Image attachment preview bar if photo(s) selected */}
          {attachments.length > 0 && !showThreeSlotUpload && (
            <div className="flex flex-wrap items-center gap-2 p-2.5 bg-slate-900 text-white rounded-2xl border border-slate-800 shadow-lg w-fit max-w-full animate-fade-in mb-1">
              <div className="flex items-center gap-2">
                {attachments.map((imgSrc, idx) => (
                  <div key={idx} className="relative group w-14 h-14 rounded-xl overflow-hidden border border-slate-700 bg-black shrink-0">
                    <img src={imgSrc} alt={`Attachment ${idx + 1}`} className="w-full h-full object-cover" />
                    <span className="absolute bottom-0.5 left-0.5 px-1 bg-black/70 text-[9px] font-bold rounded text-white">
                      #{idx + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeAttachment(idx)}
                      className="absolute top-1 right-1 p-1 bg-black/80 hover:bg-rose-600 text-white rounded-full transition cursor-pointer"
                      title="Remove this photo"
                    >
                      <X size={10} />
                    </button>
                  </div>
                ))}
              </div>

              <div className="flex flex-col pl-1 pr-3">
                <span className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
                  <span>{attachments.length}/3 Photos Attached</span>
                  <span className="text-[10px] text-blue-400 font-normal">
                    {attachments.length === 1 ? '(Front)' : attachments.length === 2 ? '(Front + Back)' : '(Front + Back + Defect)'}
                  </span>
                </span>
                <span className="text-[10px] text-slate-400">
                  {attachments.length < 3 ? 'You can add up to 3 photos before sending' : 'Ready to send for inspection'}
                </span>
              </div>
            </div>
          )}

          <div
            className={`relative flex items-end gap-1.5 border rounded-2xl px-3 py-2.5 transition-all ${
              isBlocked
                ? 'bg-slate-100/50 border-slate-200 cursor-not-allowed opacity-80'
                : 'bg-white border-slate-200/90 shadow-2xs focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-600/10'
            }`}
          >
            {/* Attachment Action Buttons (Upload Photo & Take Photo) */}
            <div className="flex items-center gap-0.5 shrink-0 mb-0.5">
              {/* 1. Upload 3 Photos Button (Front, Back, Defect) */}
              <button
                type="button"
                disabled={isLoading || isBlocked}
                onClick={() => setShowThreeSlotUpload((prev) => !prev)}
                className={`p-2 rounded-xl transition cursor-pointer text-slate-500 hover:text-blue-600 hover:bg-blue-50/60 ${
                  showThreeSlotUpload ? 'bg-blue-50 text-blue-600 font-bold' : ''
                } ${isBlocked || isLoading ? 'opacity-50 cursor-not-allowed' : ''}`}
                title="Upload Front, Back, and Damage photos"
              >
                <Layers size={18} className="text-blue-600" />
              </button>

              {/* 2. Upload from Device (Quick Select) */}
              <button
                type="button"
                disabled={isLoading || isBlocked}
                onClick={() => {
                  if (fileInputRef.current) fileInputRef.current.click();
                }}
                className={`p-2 rounded-xl transition cursor-pointer text-slate-500 hover:text-blue-600 hover:bg-blue-50/60 ${
                  isBlocked || isLoading ? 'opacity-50 cursor-not-allowed' : ''
                }`}
                title="Upload Photo from device"
              >
                <ImageIcon size={18} className="text-slate-500 hover:text-blue-600" />
              </button>

              {/* 3. Take Photo Button */}
              <button
                type="button"
                disabled={isLoading || isBlocked}
                onClick={() => setShowThreeSlotUpload(true)}
                className={`p-2 rounded-xl transition cursor-pointer text-slate-500 hover:text-blue-600 hover:bg-blue-50/60 ${
                  isBlocked || isLoading ? 'opacity-50 cursor-not-allowed' : ''
                }`}
                title="Open 3-photo camera capture"
              >
                <Camera size={18} className="text-emerald-600" />
              </button>

              {/* Hidden File Input */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                onChange={handleFileSelect}
                className="hidden"
              />
            </div>

            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value.slice(0, 2000))}
              onKeyDown={handleKeyDown}
              placeholder={getPlaceholder()}
              disabled={isLoading || isBlocked}
              className={`flex-1 bg-transparent border-0 outline-hidden focus:ring-0 text-sm text-slate-900 placeholder-slate-400 resize-none max-h-[140px] py-1 custom-scrollbar leading-relaxed ${
                isBlocked ? 'cursor-not-allowed text-slate-400 select-none' : ''
              }`}
              style={{ minHeight: '24px' }}
            />

            <button
              type="button"
              disabled={isLoading || isBlocked}
              onClick={toggleVoiceInput}
              className={`p-2 rounded-xl transition cursor-pointer shrink-0 ${
                isListening
                  ? 'bg-rose-50 text-rose-600 ring-2 ring-rose-200 animate-pulse'
                  : 'text-slate-500 hover:text-blue-600 hover:bg-blue-50/60'
              } ${isBlocked || isLoading ? 'opacity-50 cursor-not-allowed' : ''}`}
              title={isListening ? 'Stop voice input' : 'Voice input (Speech-to-Text)'}
              aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
            >
              {isListening ? <MicOff size={18} /> : <Mic size={18} />}
            </button>

            <button
              type="submit"
              disabled={!canSubmit}
              className={`flex items-center justify-center p-2.5 rounded-xl transition-all duration-200 shrink-0 ${
                canSubmit
                  ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-600/25 active:scale-[0.96] cursor-pointer'
                  : 'bg-slate-100 text-slate-300 cursor-not-allowed'
              }`}
              title="Send message"
            >
              <SendHorizontal size={16} className={isLoading ? 'animate-pulse' : ''} />
            </button>
          </div>

          <div className="flex justify-between items-center px-1">
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-slate-400 font-medium">
                Press <span className="font-semibold">Enter</span> to send, <span className="font-semibold">Shift+Enter</span> for new line
              </span>
            </div>
            <span
              className={`text-[10px] font-semibold ${
                text.length >= 1900 ? 'text-rose-500' : 'text-slate-400'
              }`}
            >
              {text.length}/2000
            </span>
          </div>
        </div>
      </form>

      {/* Live Camera Modal */}
      <CameraModal
        isOpen={isCameraOpen}
        onClose={() => setIsCameraOpen(false)}
        onCapture={handleCameraCapture}
      />
    </>
  );
};
