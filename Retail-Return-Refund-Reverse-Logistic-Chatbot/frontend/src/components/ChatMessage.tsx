import { useState, useEffect, useMemo, memo } from 'react';
import { AlertCircle, CheckCircle, Activity, User, Sparkles, ChevronLeft, ChevronRight, RefreshCw, Wallet, X, Home, Pencil, Package, Bell, Clock } from 'lucide-react';
import logo from '../assets/square_logo_black.png';
import { ThreeSlotUpload } from './ThreeSlotUpload';
import { addEscalationNote } from '../services/api';

/**
 * Out-of-stock product carousel with 3 fixed action buttons:
 * - Replacement Product
 * - Refund for Previous Product
 * - Cancel Request
 */
const extractStringArrayFromText = (str) => {
  if (!str || typeof str !== 'string') return null;
  const match = str.match(/\[\s*(?:["'][^"'\r\n]+["']\s*,\s*)*["'][^"'\r\n]+["']\s*,?\s*\]/);
  if (!match) return null;
  const rawMatch = match[0];
  const items = [...rawMatch.matchAll(/["']([^"'\r\n]+)["']/g)]
    .map((m) => m[1].replace(/^[[\](<`]+|[[\])>'`]+$/g, '').trim())
    .filter((p) => p.length > 0 && p.length <= 80);
  return items.length > 0 ? { rawMatch, items } : null;
};

const cleanJsonArrayFromText = (str) => {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/\[\s*(?:["'][^"'\r\n]+["']\s*,\s*)*["'][^"'\r\n]+["']\s*,?\s*\]/g, '')
    .replace(/\[\s*"[^"]*"\s*(?:,\s*"[^"]*"\s*)*,?\s*\]/g, '')
    .replace(/\[\s*\]/g, '')
    .trim();
};

/**
 * Sanitizes image URLs from markdown links [Image](https://...) or raw strings
 */
const cleanImageUrl = (raw) => {
  if (!raw || typeof raw !== 'string') return '';
  let str = raw.replace(/[`]/g, '').trim();
  const mdMatch = str.match(/\((https?:\/\/[^)]+)\)/) || str.match(/\[(https?:\/\/[^\]]+)\]/);
  if (mdMatch) return mdMatch[1].trim();
  const urlMatch = str.match(/(https?:\/\/[^\s)`\]>]+)/i);
  if (urlMatch) return urlMatch[1].trim();
  return str.replace(/^[[\](<`]+|[[\])>'`]+$/g, '').trim();
};

const checkRequiresImageUpload = (str) => {
  if (!str || typeof str !== 'string') return false;
  const s = str.toLowerCase();
  if (
    s.includes('authentic photo confirmed') ||
    s.includes('successfully processed') ||
    s.includes('automatically approved') ||
    s.includes('pickup has been scheduled') ||
    /case\s*id\s*[:*`\s]+case\d+/i.test(s)
  ) {
    return false;
  }
  return (
    ((s.includes('upload') || s.includes('share') || s.includes('send') || s.includes('attach') || s.includes('provide')) &&
      (s.includes('image') || s.includes('photo') || s.includes('picture') || s.includes('evidence'))) ||
    (s.includes('provide') && (s.includes('three separate photos') || s.includes('front view photo') || s.includes('damaged part photo') || s.includes('required photos'))) ||
    s.includes('three separate photos') ||
    s.includes('front view photo') ||
    s.includes('back view photo') ||
    s.includes('damaged part photo') ||
    s.includes('take a photo') ||
    s.includes('take the photo') ||
    s.includes('once the image is uploaded') ||
    s.includes('product for validation') ||
    s.includes('validate it and proceed') ||
    s.includes('clear photo') ||
    s.includes('clear image')
  );
};

const OutOfStockCard = ({ questionText, products, options, onQuickReply, messageId, onHome }) => {
  const [currentIdx, setCurrentIdx] = useState(0);
  const [imgError, setImgError] = useState(false);
  const [actionDone, setActionDone] = useState(null);

  const product = products[currentIdx] || {};
  const cleanedQuestion = cleanJsonArrayFromText(questionText);

  const defaultOptions = [
    'Replacement for the product',
    'Refund for previous selected Product',
    'Cancel request'
  ];

  const optionsToRender = (Array.isArray(options) && options.length > 0)
    ? options
    : defaultOptions;

  const goPrev = () => { setCurrentIdx((i) => Math.max(i - 1, 0)); setImgError(false); };
  const goNext = () => { setCurrentIdx((i) => Math.min(i + 1, products.length - 1)); setImgError(false); };

  const handleAction = (choiceText) => {
    if (actionDone) return;
    const isCancel = /cancel/i.test(choiceText);
    const isRefund = /refund/i.test(choiceText);

    let textToSend = choiceText;
    if (!isCancel && !isRefund && product?.product_name) {
      if (!choiceText.toLowerCase().includes(product.product_name.toLowerCase())) {
        textToSend = `${choiceText} - ${product.product_name}`;
      }
    }

    setActionDone(choiceText);
    onQuickReply(textToSend);
  };

  const cleanImg = cleanImageUrl(product.image_url);

  useEffect(() => {
    if (!cleanImg) return;
    const img = new Image();
    img.onload = () => setImgError(false);
    img.onerror = () => setImgError(true);
    img.src = cleanImg;
  }, [cleanImg]);

  return (
    <div className="flex flex-col gap-0 bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">

      {/* Question text */}
      {cleanedQuestion && (
        <div className="px-4 py-3 bg-white border-b border-slate-100">
          <p className="text-[13px] font-medium text-slate-800 leading-relaxed">{cleanedQuestion}</p>
        </div>
      )}

      {/* Product counter */}
      {products.length > 1 && (
        <p className="text-[10px] text-slate-400 font-semibold text-center pt-2">
          Option {currentIdx + 1} of {products.length}
        </p>
      )}

      {/* Image area */}
      <div className="relative bg-slate-50 flex items-center justify-center" style={{ height: 190 }}>
        {/* Prev button */}
        {products.length > 1 && currentIdx > 0 && (
          <button
            onClick={goPrev}
            className="absolute left-2 z-10 w-7 h-7 rounded-full bg-white/90 shadow border border-slate-200 flex items-center justify-center text-slate-900 hover:bg-slate-100 transition cursor-pointer"
          >
            <ChevronLeft size={14} />
          </button>
        )}

        {cleanImg && !imgError ? (
          <div
            key={product.product_id || cleanImg}
            className="w-full h-full bg-contain bg-center bg-no-repeat p-3"
            style={{ backgroundImage: `url("${cleanImg}")` }}
            role="img"
            aria-label={product.product_name}
          />
        ) : (
          <div className="flex flex-col items-center justify-center text-slate-300 gap-2 w-full h-full">
            <Sparkles size={28} />
            <span className="text-xs text-slate-400">No image available</span>
          </div>
        )}

        {/* Next button */}
        {products.length > 1 && currentIdx < products.length - 1 && (
          <button
            onClick={goNext}
            className="absolute right-2 z-10 w-7 h-7 rounded-full bg-white/90 shadow border border-slate-200 flex items-center justify-center text-slate-900 hover:bg-slate-100 transition cursor-pointer"
          >
            <ChevronRight size={14} />
          </button>
        )}

        {/* Dot indicators */}
        {products.length > 1 && (
          <div className="absolute bottom-2 flex gap-1">
            {products.map((_, i) => (
              <button
                key={i}
                onClick={() => { setCurrentIdx(i); setImgError(false); }}
                className={`h-1.5 rounded-full transition-all cursor-pointer ${
                  i === currentIdx ? 'w-3 bg-slate-900' : 'w-1.5 bg-slate-300'
                }`}
              />
            ))}
          </div>
        )}
      </div>

      {/* Product info */}
      <div className="px-4 py-2.5 border-t border-slate-100 bg-white">
        <p className="text-[13px] font-semibold text-slate-800 leading-snug">{product.product_name}</p>
        {product.stock_quantity !== undefined && (
          <p className="text-[11px] text-emerald-600 font-semibold mt-0.5">
            ✓ In stock: {product.stock_quantity} units
          </p>
        )}
      </div>

      {/* Dynamic Action Buttons */}
      <div className="flex flex-col border-t border-slate-100">
        {actionDone ? (
          <div className="py-3 text-center text-[13px] font-semibold text-emerald-600">
            ✓ {actionDone}
          </div>
        ) : (
          optionsToRender.map((optText, optIdx) => {
            const isCancel = /cancel/i.test(optText);
            const isRefund = /refund/i.test(optText);
            return (
              <button
                key={optIdx}
                id={`oos-action-${optIdx}-${messageId}`}
                onClick={() => handleAction(optText)}
                className={`w-full py-3 px-4 text-[13px] font-semibold flex items-center justify-center gap-2 transition cursor-pointer border-b border-slate-100 last:border-b-0 ${
                  isCancel
                    ? 'text-rose-500 hover:bg-rose-50 active:bg-rose-100'
                    : 'text-slate-800 hover:bg-slate-50 active:bg-slate-100'
                }`}
              >
                {isCancel ? (
                  <X size={14} />
                ) : isRefund ? (
                  <Wallet size={14} className="text-slate-500" />
                ) : (
                  <RefreshCw size={14} className="text-slate-500" />
                )}
                {optText}
              </button>
            );
          })
        )}
        {!actionDone && onHome && (
          <button
            id={`oos-action-home-${messageId}`}
            onClick={onHome}
            className="w-full py-3 px-4 text-[13px] font-semibold flex items-center justify-center gap-2 transition cursor-pointer border-t border-slate-100 text-slate-800 hover:bg-slate-50 active:bg-slate-100"
          >
            <Home size={14} className="text-blue-600" />
            <span>Home</span>
          </button>
        )}
      </div>
    </div>
  );
};

/**
 * Format timestamps into human-readable local time (e.g. 10:24 AM)
 */
const formatTime = (date) => {
  if (!date) return '';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

/**
 * Parses an AI response to extract quick-reply button options.
 *
 * Handles four formats the AI may return:
 *  A) Bold lines after "confirm:"      → **Yes, this is my product**\n**No**\nor\n**Cancel**
 *  B) Bullet lines after "confirm:"    → • Option A\n• Option B
 *  C) Inline  "confirm X, Y, or Z"    → plain comma/or list on same line
 *  D) Colon/Semicolon list            → "reason: Damaged product, Not working..."
 *  E) Simple  "yes or no" anywhere    → ['Yes', 'No']
 */
const extractQuickReplyOptions = (text) => {
  if (!text) return [];

  // Do not turn photo upload instructions into quick-reply buttons
  if (checkRequiresImageUpload(text)) {
    return [];
  }

  // Do not extract buttons if message indicates handoff to Customer Support / Support Team or asks for photo upload
  if (/customer support|support team|customer care|connect you with|representative/i.test(text) || checkRequiresImageUpload(text)) {
    return [];
  }

  // --- Pattern 0: String array embedded anywhere in text (e.g. ["Yes, I want a replacement","Same Product, I want Replacement","No, I want a refund",]) ---
  const embedded = extractStringArrayFromText(text);
  if (embedded && embedded.items.length >= 2) {
    return embedded.items;
  }

  // --- Pattern A+B: Any lines after "confirm:" / "choose:" / "select:" ---
  const afterConfirmMatch = text.match(
    /(?:please\s+)?(confirm|choose|select|options?)[:\s]*\n([\s\S]+)/i
  );
  if (afterConfirmMatch) {
    const segment = afterConfirmMatch[2];
    const options = segment
      .split('\n')
      .map((line) =>
        line
          .replace(/^\s*[•-]\s*/, '')   // strip bullet symbols
          .replace(/\*\*/g, '')            // strip bold markers
          .replace(/^\s*\*\s+/, '')        // strip asterisk bullets
          .trim()
      )
      .filter((p) => p.length > 2 && p.length <= 80 && !/^(or|and)[.!?]?$/i.test(p))
      .map((p) => p.replace(/^["']|["']$/g, '').replace(/[.!?]+$/, '').trim()) // strip outer quotes
      .filter((p) => p.length > 0);

    if (options.length >= 2) return options;
  }

  // --- Pattern C: Inline "confirm X, Y[, or Z]" (handles quotes containing commas) ---
  const confirmMatch = text.match(
    /confirm[:\s]+(["'A-Za-z][^.!?\n]{0,180})/i
  );
  if (confirmMatch) {
    const rawSegment = confirmMatch[1];
    let parts = [];
    const quoteMatches = [...rawSegment.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => (m[1] || m[2]).trim());
    if (quoteMatches.length >= 2) {
      parts = quoteMatches;
    } else {
      parts = rawSegment
        .split(/,\s*/)
        .flatMap((chunk) => chunk.split(/\s+or\s+|\s*\/\s*/i))
        .map((p) => p.replace(/^(or|and)\s+/i, '').replace(/^["']|["']$/g, '').replace(/[.!?]+$/, '').trim())
        .filter((p) => p.length > 0 && p.length <= 60);
    }
    if (parts.length >= 2) return parts;
  }

  // --- Pattern G (multi-option): Dynamic Refund / Replacement / Exchange choices when 2+ options are offered ---
  if (/(?:prefer|would you like|choose|select|proceed with|want)[^.?!\n]*\b(?:refund|replacement|exchange)\b/i.test(text)) {
    const opts = [];
    if (/\brefund\b/i.test(text)) opts.push('Refund');
    if (/\breplacement\b/i.test(text)) opts.push('Replacement');
    if (/\bexchange\b/i.test(text)) opts.push('Exchange');
    if (opts.length >= 2) return opts;
  }

  // --- Pattern F: Asking for return reason ("reason for the return (for example / such as ...)") ---
  if (/(?:reason for (?:the |your )?return|let me know the reason|share the reason)/i.test(text)) {
    const exampleMatch = text.match(/\((?:for example[^,]*,|such as|e\.g\.?,?)\s*(?:whether it is\s+)?([^)]+)\)/i);
    if (exampleMatch) {
      const reasons = exampleMatch[1]
        .split(/,\s*|\s+or\s+/i)
        .map((r) => r.replace(/^(?:or|and|has|is)\s+/i, '').trim())
        .filter((r) => r.length > 1 && r.length <= 40)
        .map((r) => r.charAt(0).toUpperCase() + r.slice(1));
      if (reasons.length >= 2) return reasons;
    }
  }

  // --- Pattern G (single-option): Only one resolution is eligible ---
  if (/(?:prefer|would you like|choose|select|proceed with|want)[^.?!\n]*\b(?:refund|replacement|exchange)\b/i.test(text)) {
    const opts = [];
    if (/\brefund\b/i.test(text)) opts.push('Refund');
    if (/\breplacement\b/i.test(text)) opts.push('Replacement');
    if (/\bexchange\b/i.test(text)) opts.push('Exchange');
    if (opts.length === 1 && (/only eligible for/i.test(text) || /would you like to proceed with/i.test(text))) {
      return [opts[0], 'Cancel the request'];
    }
  }

  // --- Pattern I: Yes / No / Cancel / Option lines block at the end of message ---
  const asksForChoice = /\?|choose|select|confirm|prefer|would you like|which/i.test(text);
  const allLines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (asksForChoice && allLines.length >= 2) {
    const optionCandidateIdx = allLines.findIndex((l, idx) => {
      if (idx === 0) return false;
      const plain = l.replace(/\*\*/g, '').replace(/^["']|["']$/g, '').trim();
      const isYesNoCancel = /^(yes|no|cancel|proceed|other)\b/i.test(plain);
      const isNumberedOrBulleted = /^(?:\d+[.)]|[•*-])\s+/.test(l);
      return isYesNoCancel || isNumberedOrBulleted;
    });

    if (optionCandidateIdx !== -1) {
      const candidates = allLines.slice(optionCandidateIdx);
      const validOptions = candidates
        .map((l) => l.replace(/^(?:\d+[.)]|[•*-])\s+/, '').replace(/\*\*/g, '').replace(/^["']|["']$/g, '').trim())
        .filter((l) => l.length > 0 && l.length <= 80);
      const looksLikeMetadata = validOptions.some((o) => /^[^:]{2,40}:\s+\S/.test(o) || /:$/.test(o));
      if (validOptions.length >= 2 && !looksLikeMetadata) {
        return validOptions;
      }
    }
  }

  return [];
};

/**
 * Removes the option section from message text when those options are shown as buttons.
 * Cuts from the "Please confirm:" trigger line (inclusive) to end of message.
 * Falls back to cutting from the first bullet or bold-option line.
 */
const stripBulletSection = (text) => {
  if (!text) return text;
  text = text
    .replace(/\[\s*(?:["'][^"'\r\n]+["']\s*,\s*)*["'][^"'\r\n]+["']\s*,?\s*\]/g, '')
    .replace(/\[\s*\]/g, '')
    .trim();
  const lines = text.split('\n');

  // Primary: find "Please confirm:" / "confirm:" as its own line and cut from there
  const confirmLineIdx = lines.findIndex((l) =>
    /^\s*(?:please\s+)?(?:confirm|choose|select)[:\s.!?]*$/i.test(l.trim())
  );
  if (confirmLineIdx !== -1) {
    return lines.slice(0, confirmLineIdx).join('\n').trimEnd();
  }

  // Fallback 1: find first bold-option line (**text**) or bullet line and cut from there
  const firstOptionIdx = lines.findIndex((l) =>
    /^\s*[•-]\s+/.test(l) ||          // bullet symbols
    /^\s*\*\*[^*]/.test(l)              // bold markdown **text
  );
  if (firstOptionIdx !== -1) {
    return lines
      .slice(0, firstOptionIdx)
      .join('\n')
      .trimEnd()
      .replace(/[:\s]+$/, '')             // trim trailing colon/spaces
      .trimEnd();
  }

  // Fallback 3: Yes / No / Cancel or option line blocks at the end of the message
  const cleanLines = lines.map((l) => l.trim()).filter(Boolean);
  if (cleanLines.length >= 2) {
    const optIdx = cleanLines.findIndex((l, idx) => {
      if (idx === 0) return false;
      const plain = l.replace(/\*\*/g, '').replace(/^["']|["']$/g, '').trim();
      return /^(yes|no|cancel|proceed|other)\b/i.test(plain) || /^(?:\d+[.)]|[•*-])\s+/.test(l);
    });

    if (optIdx !== -1) {
      const firstLineToCut = cleanLines[optIdx];
      const cutIdx = lines.findIndex((l) => l.trim() === firstLineToCut);
      if (cutIdx !== -1) {
        return lines.slice(0, cutIdx).join('\n').trimEnd();
      }
    }
  }

  return text;
};

/**
 * Meesho-style quick-reply buttons: full-width, stacked, thin border, indigo text.
 * All buttons are shown until one is clicked — then others hide and selected shows ✓.
 */
const QuickReplyButtons = ({ options, onQuickReply, messageId, onHome, showOtherInput = false }) => {
  const [clicked, setClicked] = useState(null);
  const [otherText, setOtherText] = useState('');

  const handleClick = (choice) => {
    if (clicked !== null) return;
    setClicked(choice);
    onQuickReply(choice);
  };

  const handleOtherSubmit = (e) => {
    e.preventDefault();
    const trimmed = otherText.trim();
    if (!trimmed || clicked !== null) return;
    setClicked(trimmed);
    onQuickReply(trimmed);
  };

  const handleHomeClick = () => {
    if (clicked !== null) return;
    setClicked('Home');
    if (onHome) onHome();
  };

  return (
    <div className="flex flex-col mt-3 pt-2 border-t border-slate-100 overflow-hidden rounded-b-xl -mb-3 -mx-4">
      {options.map((option, idx) => {
        const isClicked = clicked === option;
        const isDisabled = clicked !== null;

        // Hide un-selected buttons once a choice is made
        if (isDisabled && !isClicked) return null;

        return (
          <button
            key={option}
            id={`quick-reply-${idx}-${messageId}`}
            onClick={() => handleClick(option)}
            disabled={isDisabled}
            className={`
              w-full py-3 px-4 text-sm font-semibold text-center select-none
              border-t border-slate-100 transition-all duration-200
              ${isClicked
                ? 'bg-blue-600 text-white font-bold shadow-xs'
                : 'bg-white text-slate-800 hover:bg-blue-50/60 hover:text-blue-600 cursor-pointer'
              }
            `}
          >
            {isClicked ? `✓  ${option}` : option}
          </button>
        );
      })}

      {/* Inline Other reason input row */}
      {showOtherInput && (clicked === null || !options.includes(clicked) && clicked !== 'Home') && (
        clicked !== null ? (
          <div className="w-full py-3 px-4 text-sm font-bold text-center bg-blue-600 text-white border-t border-slate-100">
            ✓  {clicked}
          </div>
        ) : (
          <form
            onSubmit={handleOtherSubmit}
            className="w-full py-2.5 px-4 border-t border-slate-100 bg-white flex items-center gap-2"
          >
            <span className="text-sm font-semibold text-slate-800 shrink-0">Others:</span>
            <input
              type="text"
              value={otherText}
              onChange={(e) => setOtherText(e.target.value)}
              placeholder="Enter other reason..."
              className="flex-1 text-sm text-slate-900 placeholder:text-slate-400 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <button
              type="submit"
              disabled={!otherText.trim()}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-400 text-white transition cursor-pointer disabled:cursor-not-allowed shrink-0"
            >
              Send
            </button>
          </form>
        )
      )}

      {/* Home button row below options (below Cancel the request) */}
      {onHome && (clicked === null || clicked === 'Home') && (
        <button
          id={`quick-reply-home-${messageId}`}
          onClick={handleHomeClick}
          disabled={clicked !== null}
          className={`
            w-full py-3 px-4 text-sm font-semibold text-center select-none
            border-t border-slate-100 transition-all duration-200 flex items-center justify-center gap-2
            ${clicked === 'Home'
              ? 'bg-blue-600 text-white font-bold shadow-xs'
              : 'bg-white text-slate-800 hover:bg-blue-50/60 hover:text-blue-600 cursor-pointer'
            }
          `}
        >
          <Home size={15} className={clicked === 'Home' ? 'text-white' : 'text-blue-600'} />
          <span>Home</span>
        </button>
      )}
    </div>
  );
};

/**
 * Renders bold text (**bold**) and bulleted list lines from AI responses.
 * Image URLs are detected globally (label+url any format) and rendered as <img> tags.
 */
const RenderFormattedMessage = ({ text }) => {
  if (!text) return null;

  // ── Step 1: Strip empty brackets [ ], raw array strings, and replace image URL occurrences ──
  const IMAGE_PLACEHOLDER = '§§IMG§§';
  const imageUrls = [];

  const preprocessed = text
    .replace(/\[\s*(?:["'][^"'\r\n]+["']\s*,\s*)*["'][^"'\r\n]+["']\s*,?\s*\]/g, '')
    .replace(/\[\s*\]/g, '') // Strip all empty [] brackets
    // Match Markdown link syntax: [url](url) or ![alt](url) or Image URL: [url](url)
    .replace(/(?:Image\s*URL\s*:\s*)?!?\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/gi, (_, url) => {
      imageUrls.push(url.trim());
      return IMAGE_PLACEHOLDER;
    })
    // Match "Image URL: https://..." or "Image URL: <https://...>"
    .replace(/Image\s*URL\s*:\s*[\r\n\s]*<?(https?:\/\/[^\s>\r\n]+)>?/gi, (_, url) => {
      imageUrls.push(url.trim());
      return IMAGE_PLACEHOLDER;
    })
    // Match bare image URL lines (url with image extension, possibly with query string)
    .replace(/^(https?:\/\/[^\s\r\n]+\.(?:jpg|jpeg|png|webp|gif|svg|avif|bmp)(\?[^\s\r\n]*)?)$/gim, (_, url) => {
      imageUrls.push(url.trim());
      return IMAGE_PLACEHOLDER;
    })
    // Remove leftover "Image URL:" labels with nothing after them
    .replace(/Image\s*URL\s*:\s*$/gim, '')
    // Collapse 3+ consecutive blank lines into 2
    .replace(/\n{3,}/g, '\n\n');

  const lines = preprocessed.split('\n');
  let imgIdx = 0; // tracks which image URL to use when hitting a placeholder

  return (
    <div className="space-y-1.5 text-[14px] leading-relaxed text-slate-800 break-words">
      {lines.map((line, lineIdx) => {
        let trimmed = line.trim();
        if (!trimmed) return <p key={lineIdx} className="min-h-[1rem]" />;

        // ── Render image placeholder ─────────────────────────────────────
        if (trimmed === IMAGE_PLACEHOLDER) {
          const src = imageUrls[imgIdx++] || '';
          if (!src) return null;
          return (
            <div key={lineIdx} className="my-3">
              <div
                className="h-52 w-full max-w-sm rounded-xl bg-contain bg-center bg-no-repeat border border-slate-200 shadow-sm bg-slate-50"
                style={{ backgroundImage: `url("${src}")` }}
                role="img"
                aria-label="Product"
              />
            </div>
          );
        }

        // Check if line is a markdown heading (#, ##, ###, etc.)
        const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
        const headingLevel = headingMatch ? headingMatch[1].length : 0;
        if (headingMatch) {
          trimmed = headingMatch[2].trim();
        }

        // Check if line is a bullet point
        const isBullet = !headingMatch && (trimmed.startsWith('* ') || trimmed.startsWith('- ') || trimmed.startsWith('• '));
        if (isBullet) {
          trimmed = trimmed.replace(/^(\*\s*|-\s*|•\s*)/, '');
        }

        // Bold parsing helper
        const parts = trimmed.split(/(\*\*.*?\*\*)/g);
        const content = parts.map((part, partIdx) => {
          if (part.startsWith('**') && part.endsWith('**')) {
            return (
              <strong key={partIdx} className="font-semibold text-slate-900 bg-slate-200/50 px-0.5 rounded">
                {part.slice(2, -2)}
              </strong>
            );
          }
          return part;
        });

        if (headingMatch) {
          const sizeClass = headingLevel <= 2 ? 'text-[15px]' : 'text-[14px]';
          return (
            <h4 key={lineIdx} className={`${sizeClass} font-bold text-slate-900 pt-2 pb-0.5`}>
              {content}
            </h4>
          );
        }

        if (isBullet) {
          return (
            <ul key={lineIdx} className="list-disc pl-5 my-1">
              <li className="text-slate-700">{content}</li>
            </ul>
          );
        }

        return (
          <p key={lineIdx} className="min-h-[1rem]">
            {content}
          </p>
        );
      })}
    </div>
  );
};

/**
 * Inline product image card — shown inside the text bubble when the agent
 * presents the user's most recently delivered order for confirmation.
 * Renders: product image → product name → order ID.
 */
const InlineProductCard = ({ card }) => {
  const [imgError, setImgError] = useState(false);

  const isAlreadyRequested = Boolean(card.existing_request) ||
    (Array.isArray(card.ineligible_reasons) && card.ineligible_reasons.some((r) => /already\s*(?:requested|initiated)/i.test(r)));

  const isNotEligible =
    isAlreadyRequested ||
    /not[\s_-]*eligible/i.test(card.eligible_status || '') ||
    /ineligible/i.test(card.eligible_status || '') ||
    (card.elapsed_days != null && card.return_window_days != null && Number(card.elapsed_days) > Number(card.return_window_days));

  const rawImg = card.image_url || (Array.isArray(card.images) ? card.images[0] : '');
  const activeImg = cleanImageUrl(rawImg);

  useEffect(() => {
    if (!activeImg) return;
    const img = new Image();
    img.onload = () => setImgError(false);
    img.onerror = () => setImgError(true);
    img.src = activeImg;
  }, [activeImg]);

  return (
    <div className="my-3 rounded-2xl border border-slate-200 overflow-hidden bg-white shadow-sm">
      {/* Not eligible red banner above image */}
      {isNotEligible && (
        <div className="w-full py-2 px-3 bg-red-50 border-b border-red-100 flex items-center justify-center gap-1.5 text-xs font-bold text-red-600">
          <AlertCircle size={14} className="text-red-500 shrink-0" />
          <span>{isAlreadyRequested ? 'This product is already requested' : 'Not eligible'}</span>
        </div>
      )}

      {/* Image */}
      <div className="bg-white flex items-center justify-center" style={{ height: 190 }}>
        {activeImg && !imgError ? (
          <div
            className="w-full h-full bg-contain bg-center bg-no-repeat p-3"
            style={{ backgroundImage: `url("${activeImg}")` }}
            role="img"
            aria-label={card.product_name}
          />
        ) : (
          <div className="flex flex-col items-center justify-center text-slate-300 gap-2">
            <Sparkles size={28} />
            <span className="text-xs text-slate-400">No image available</span>
          </div>
        )}
      </div>
      {/* Info */}
      <div className="px-4 py-3 border-t border-slate-100 flex flex-col gap-1.5 bg-white">
        <p className="text-[13px] font-semibold text-slate-900 leading-snug">{card.product_name}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 font-medium">
          {card.order_id && (
            <span>Order ID: <strong className="text-slate-800">{card.order_id}</strong></span>
          )}
          <span>Qty: <strong className="text-slate-800">{card.quantity || card.purchased_quantity || '1'}</strong></span>
          {card.product_id && (
            <span>Product ID: <strong className="text-slate-800">{card.product_id}</strong></span>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * Product card carousel with image, eligibility status, and 3 fixed action buttons:
 * - Return the product
 * - Cancel the request
 * - Home
 */
const isCardNotEligible = (c) => {
  if (!c) return false;
  const alreadyReq = Boolean(c.existing_request) ||
    (Array.isArray(c.ineligible_reasons) && c.ineligible_reasons.some((r) => /already\s*(?:requested|initiated)/i.test(r)));
  return (
    alreadyReq ||
    /not[\s_-]*eligible/i.test(c.eligible_status || '') ||
    /ineligible/i.test(c.eligible_status || '') ||
    (c.elapsed_days != null && c.return_window_days != null && Number(c.elapsed_days) > Number(c.return_window_days))
  );
};

const ProductCarousel = ({ cards: rawCards, questionText, onQuickReply, messageId, onHome, options }) => {
  const cards = useMemo(() => {
    if (!Array.isArray(rawCards)) return rawCards;
    return [...rawCards].sort((a, b) => (isCardNotEligible(a) ? 1 : 0) - (isCardNotEligible(b) ? 1 : 0));
  }, [rawCards]);

  const [currentCard, setCurrentCard]   = useState(0);
  const [currentImage, setCurrentImage] = useState(0);
  const [imgError, setImgError]         = useState(false);
  const [actionDone, setActionDone]     = useState(null); // 'return' | 'cancel'

  const card = (Array.isArray(cards) && cards[currentCard]) ? cards[currentCard] : {};
  const images = (Array.isArray(card.images) && card.images.length > 0)
    ? card.images
    : (card.image_url ? [card.image_url] : []);
  const rawImg = images[currentImage] || images[0] || card.image_url || '';
  const activeImg = cleanImageUrl(rawImg);

  const isAlreadyRequested = Boolean(card.existing_request) ||
    (Array.isArray(card.ineligible_reasons) && card.ineligible_reasons.some((r) => /already\s*(?:requested|initiated)/i.test(r)));

  const isNotEligible =
    isAlreadyRequested ||
    /not[\s_-]*eligible/i.test(card.eligible_status || '') ||
    /ineligible/i.test(card.eligible_status || '') ||
    (card.elapsed_days != null && card.return_window_days != null && Number(card.elapsed_days) > Number(card.return_window_days));

  // Check if this carousel is presenting out-of-stock replacement options
  const isOutOfStock =
    /out\s*of\s*stock/i.test(questionText || '') ||
    /replacement\s*option/i.test(questionText || '') ||
    (Array.isArray(options) && options.some((opt) => /replacement|refund/i.test(opt)));

  const embeddedArray = extractStringArrayFromText(questionText);
  const rawOptions = (Array.isArray(options) && options.length > 0)
    ? options
    : (embeddedArray?.items || null);

  const defaultOOSOptions = [
    'Yes, I want a replacement',
    'Same Product, I want Replacement',
    'No, I want a refund'
  ];

  const effectiveOptions = rawOptions || (isOutOfStock ? defaultOOSOptions : null);

  useEffect(() => {
    if (!activeImg) return;
    const img = new Image();
    img.onload = () => setImgError(false);
    img.onerror = () => setImgError(true);
    img.src = activeImg;
  }, [activeImg]);

  const goNextCard = (e) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    setCurrentCard((c) => Math.min(c + 1, (cards?.length || 1) - 1));
    setCurrentImage(0);
    setImgError(false);
    setActionDone(null);
  };

  const goPrevCard = (e) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    setCurrentCard((c) => Math.max(c - 1, 0));
    setCurrentImage(0);
    setImgError(false);
    setActionDone(null);
  };

  const handleAction = (type) => {
    if (actionDone) return;
    setActionDone(type);
    if (type === 'return') {
      const prodId = card.product_id || card.productId || null;
      const label = card.order_id
        ? `Return the product - Order ID: ${card.order_id}`
        : 'Return the product';
      onQuickReply(label, null, prodId);
    } else if (type === 'cancel') {
      onQuickReply('Cancel the request');
    }
  };

  const handleDynamicAction = (choiceText) => {
    if (actionDone) return;
    setActionDone(choiceText);

    const isCancel = /cancel/i.test(choiceText);
    const prodId = card.product_id || card.productId || null;

    if (isCancel) {
      onQuickReply('Cancel the request');
      return;
    }

    onQuickReply(choiceText, null, prodId);
  };

  const cleanedPrompt = cleanJsonArrayFromText(questionText)
    .replace(/\s*(?:Here are your recent (?:orders|items)[^:]*:)?\s*(?:\n?\s*(?:\d+\.|[•\-*])\s+[\s\S]*)$/i, '')
    .replace(/\*\*/g, '')
    .trim();
  const displayPrompt = cleanedPrompt || (cards && cards.length > 1
    ? 'Please select the product you want to return or replace:'
    : 'Is this the product you want to return or replace?');

  return (
    <div className="px-4 py-3 rounded-2xl border text-sm leading-relaxed bg-white text-slate-800 border-slate-200/90 shadow-2xs rounded-tl-xs flex flex-col w-full">
      {/* Prompt / Question text */}
      <p className="text-[14px] font-medium text-slate-800 leading-relaxed mb-3">
        {displayPrompt}
      </p>

      {/* Inner Product Card */}
      <div className="rounded-2xl border border-slate-200/90 overflow-hidden bg-white shadow-sm mb-2">
        {/* Not eligible red banner above image */}
        {isNotEligible && (
          <div className="w-full py-2 px-3 bg-red-50 border-b border-red-100 flex items-center justify-center gap-1.5 text-xs font-bold text-red-600">
            <AlertCircle size={14} className="text-red-500 shrink-0" />
            <span>{isAlreadyRequested ? 'This product is already requested' : 'Not eligible'}</span>
          </div>
        )}

        {/* Image area */}
        <div className="relative bg-white flex items-center justify-center" style={{ height: 210 }}>

          {/* ── Eligible green overlay badge on image ── */}
          {!isNotEligible && card.eligible_status && /eligible/i.test(card.eligible_status) && (
            <div className="absolute top-2 left-2 z-10 flex items-center gap-1 px-2 py-1 rounded-full bg-emerald-500/80 backdrop-blur-sm shadow-sm">
              <CheckCircle size={11} className="text-white shrink-0" />
              <span className="text-[10px] font-bold text-white tracking-wide">Eligible for return</span>
            </div>
          )}
          {/* Prev card button */}
          {cards && cards.length > 1 && currentCard > 0 && (
            <button
              type="button"
              onClick={goPrevCard}
              className="absolute left-2.5 z-10 w-7 h-7 rounded-full bg-white/95 shadow border border-slate-200 flex items-center justify-center text-slate-800 hover:bg-slate-100 transition cursor-pointer"
              title="Previous product"
            >
              <ChevronLeft size={14} />
            </button>
          )}

          {activeImg && !imgError ? (
            <div
              key={`${card.order_id || ''}-${activeImg}-${currentCard}`}
              className="w-full h-full bg-contain bg-center bg-no-repeat p-4"
              style={{ backgroundImage: `url("${activeImg}")` }}
              role="img"
              aria-label={card.product_name}
            />
          ) : (
            <div className="flex flex-col items-center justify-center text-slate-300 gap-2 w-full h-full">
              <Sparkles size={28} />
              <span className="text-xs text-slate-400">No image available</span>
            </div>
          )}

          {/* Next card button */}
          {cards && cards.length > 1 && currentCard < cards.length - 1 && (
            <button
              type="button"
              onClick={goNextCard}
              className="absolute right-2.5 z-10 w-7 h-7 rounded-full bg-white/95 shadow border border-slate-200 flex items-center justify-center text-slate-800 hover:bg-slate-100 transition cursor-pointer"
              title="Next product"
            >
              <ChevronRight size={14} />
            </button>
          )}

          {/* Dot indicators */}
          {cards && cards.length > 1 && (
            <div className="absolute bottom-2 flex gap-1 items-center justify-center">
              {cards.map((_, i) => (
                <button
                  type="button"
                  key={i}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setCurrentCard(i);
                    setCurrentImage(0);
                    setImgError(false);
                    setActionDone(null);
                  }}
                  className={`h-1.5 rounded-full transition-all cursor-pointer ${
                    i === currentCard ? 'w-3 bg-slate-900' : 'w-1.5 bg-slate-300'
                  }`}
                  aria-label={`Go to product ${i + 1}`}
                />
              ))}
            </div>
          )}
        </div>

        {/* Product info */}
        <div className="px-4 py-3 border-t border-slate-100 bg-white">
          <p className="text-[14px] font-bold text-slate-900 leading-snug">{card.product_name}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 font-medium mt-1">
            {card.order_id && (
              <span>Order ID: <strong className="text-slate-800">{card.order_id}</strong></span>
            )}
            <span>Qty: <strong className="text-slate-800">{card.quantity || card.purchased_quantity || '1'}</strong></span>
            {card.product_id && (
              <span>Product ID: <strong className="text-slate-800">{card.product_id}</strong></span>
            )}
          </div>
        </div>
      </div>

      {/* Prev / Next order navigation row if multiple products */}
      {cards && cards.length > 1 && (
        <div className="flex items-center justify-between px-1 mb-2 text-xs text-slate-500 font-medium">
          <button
            type="button"
            onClick={goPrevCard}
            disabled={currentCard === 0}
            className="flex items-center gap-1 font-semibold text-slate-700 disabled:opacity-30 disabled:cursor-not-allowed hover:text-blue-600 transition cursor-pointer"
          >
            <ChevronLeft size={13} /> Prev product
          </button>
          <span className="text-[11px] text-slate-400 font-semibold">
            {currentCard + 1} of {cards.length}
          </span>
          <button
            type="button"
            onClick={goNextCard}
            disabled={currentCard === cards.length - 1}
            className="flex items-center gap-1 font-semibold text-slate-700 disabled:opacity-30 disabled:cursor-not-allowed hover:text-blue-600 transition cursor-pointer"
          >
            Next product <ChevronRight size={13} />
          </button>
        </div>
      )}

      {/* Action buttons (Not Eligible / Dynamic Options / Standard Return/Cancel) */}
      <div className="flex flex-col border-t border-slate-100 overflow-hidden rounded-b-2xl -mb-3 -mx-4 mt-2">
        {actionDone ? (
          <div className="py-3 text-center text-[13px] font-semibold text-emerald-600">
            ✓ {actionDone === 'return' ? 'Return request sent' : actionDone === 'cancel' ? 'Cancellation request sent' : `${actionDone}`}
          </div>
        ) : isNotEligible ? (
          /* ── Not Eligible: Exit & Home ── */
          <>
            <button
              type="button"
              id={`product-cancel-ineligible-${messageId}-${currentCard}`}
              onClick={() => { setActionDone('cancel'); onQuickReply('Cancel the request'); }}
              className="w-full py-3 px-4 text-[13px] font-semibold text-rose-500 hover:bg-rose-50 active:bg-rose-100 transition cursor-pointer flex items-center justify-center gap-2 text-center"
            >
              <X size={14} />
              <span>Exit</span>
            </button>

            {onHome && (
              <button
                type="button"
                id={`product-home-ineligible-${messageId}-${currentCard}`}
                onClick={onHome}
                className="w-full py-3 px-4 text-[13px] font-semibold text-slate-800 hover:bg-slate-50 active:bg-slate-100 transition cursor-pointer flex items-center justify-center gap-2 border-t border-slate-100 text-center"
              >
                <Home size={14} className="text-blue-600" />
                <span>Home</span>
              </button>
            )}
          </>
        ) : effectiveOptions && effectiveOptions.length > 0 ? (
          <>
            {effectiveOptions.map((optText, optIdx) => {
              const isCancel = /cancel/i.test(optText);
              const isRefund = /refund/i.test(optText);
              return (
                <button
                  key={optIdx}
                  type="button"
                  id={`product-action-${optIdx}-${messageId}-${currentCard}`}
                  onClick={() => handleDynamicAction(optText)}
                  className={`w-full py-3 px-4 text-[13px] font-semibold flex items-center justify-center gap-2 transition cursor-pointer border-t border-slate-100 first:border-t-0 text-center ${
                    isCancel
                      ? 'text-rose-500 hover:bg-rose-50 active:bg-rose-100'
                      : 'text-slate-800 hover:bg-slate-50 active:bg-slate-100'
                  }`}
                >
                  {isCancel ? (
                    <X size={14} />
                  ) : isRefund ? (
                    <Wallet size={14} className="text-slate-500" />
                  ) : (
                    <RefreshCw size={14} className="text-slate-500" />
                  )}
                  <span>{optText}</span>
                </button>
              );
            })}

            {!effectiveOptions.some((o) => /cancel|exit/i.test(o)) && (
              <button
                type="button"
                id={`product-cancel-${messageId}-${currentCard}`}
                onClick={() => handleDynamicAction('Cancel the request')}
                className="w-full py-3 px-4 text-[13px] font-semibold text-rose-500 hover:bg-rose-50 active:bg-rose-100 transition cursor-pointer flex items-center justify-center gap-2 border-t border-slate-100 text-center"
              >
                <X size={14} />
                <span>Exit</span>
              </button>
            )}

            {onHome && (
              <button
                type="button"
                id={`product-home-${messageId}-${currentCard}`}
                onClick={onHome}
                className="w-full py-3 px-4 text-[13px] font-semibold text-slate-800 hover:bg-slate-50 active:bg-slate-100 transition cursor-pointer flex items-center justify-center gap-2 border-t border-slate-100 text-center"
              >
                <Home size={14} className="text-blue-600" />
                <span>Home</span>
              </button>
            )}
          </>
        ) : (
          <>
            {/* Button 1: Return the product */}
            <button
              type="button"
              id={`product-return-${messageId}-${currentCard}`}
              onClick={() => handleAction('return')}
              className="w-full py-3 px-4 text-[13px] font-semibold text-slate-800 hover:bg-slate-50 active:bg-slate-100 transition cursor-pointer text-center"
            >
              Return the product
            </button>

            {/* Button 2: Exit */}
            <button
              type="button"
              id={`product-cancel-${messageId}-${currentCard}`}
              onClick={() => handleAction('cancel')}
              className="w-full py-3 px-4 text-[13px] font-semibold text-rose-500 hover:bg-rose-50 active:bg-rose-100 transition cursor-pointer flex items-center justify-center gap-2 border-t border-slate-100 text-center"
            >
              <X size={14} />
              <span>Exit</span>
            </button>

            {/* Button 4: Home */}
            {onHome && (
              <button
                type="button"
                id={`product-home-${messageId}-${currentCard}`}
                onClick={onHome}
                className="w-full py-3 px-4 text-[13px] font-semibold text-slate-800 hover:bg-slate-50 active:bg-slate-100 transition cursor-pointer flex items-center justify-center gap-2 border-t border-slate-100 text-center"
              >
                <Home size={14} className="text-blue-600" />
                <span>Home</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
};

interface ChatMessageProps {
  message: any;
  onRetry?: () => void;
  onQuickReply?: (text: string, images?: any, productId?: any, labeled?: any) => void;
  onResetSession?: () => void;
  onHome?: () => void;
  onUploadPhotos?: (imgs: any, text: string, labeled?: any) => void;
  canEdit?: boolean;
  onEdit?: (newText: string) => void;
  isLastMessage?: boolean;
}

const ReturnTrackerCard = ({ tracker, onQuickReply }: { tracker: any; onQuickReply?: (text: string) => void }) => {
  const steps = Array.isArray(tracker?.steps) ? tracker.steps : [];
  const overall = String(tracker?.overall_status || 'Requested');
  const isBad = /cancel|reject|fail/i.test(overall);
  const isDone = /completed|passed|refunded|replaced/i.test(overall);

  return (
    <div className="rounded-xl border border-slate-200/90 bg-slate-50/70 p-3.5 flex flex-col gap-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-bold uppercase tracking-wider text-blue-600 bg-blue-50 border border-blue-200/80 px-2 py-0.5 rounded-md">
              {tracker.case_id}
            </span>
            <span className="text-[11px] font-semibold text-slate-500">Order {tracker.order_id}</span>
            <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-200/70 text-slate-700">
              {tracker.request_type || 'RETURN'}
            </span>
          </div>
          <p className="text-xs font-semibold text-slate-800 mt-1 truncate">{tracker.product_name}</p>
        </div>
        <span
          className={`text-[11px] font-semibold px-2.5 py-1 rounded-full border shrink-0 ${
            isBad
              ? 'bg-rose-50 text-rose-700 border-rose-200'
              : isDone
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-700 border-amber-200'
          }`}
        >
          {overall}
        </span>
      </div>

      {/* Step-by-step progress */}
      {steps.length > 0 && (
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5 pt-1">
          {steps.map((step: any, idx: number) => {
            const st = step.status;
            const dotClass =
              st === 'done'
                ? 'bg-emerald-500 text-white border-emerald-500'
                : st === 'current'
                  ? 'bg-blue-600 text-white border-blue-600 ring-2 ring-blue-200'
                  : st === 'failed'
                    ? 'bg-rose-500 text-white border-rose-500'
                    : 'bg-white text-slate-400 border-slate-300';
            return (
              <div key={step.key || idx} className="flex flex-col items-center text-center gap-1">
                <div className={`w-5 h-5 rounded-full border flex items-center justify-center text-[10px] font-bold ${dotClass}`}>
                  {st === 'done' ? '✓' : st === 'failed' ? '✕' : idx + 1}
                </div>
                <span
                  className={`text-[10px] leading-tight font-medium ${
                    st === 'done'
                      ? 'text-emerald-700'
                      : st === 'current'
                        ? 'text-blue-700 font-semibold'
                        : st === 'failed'
                          ? 'text-rose-700 font-semibold'
                          : 'text-slate-400'
                  }`}
                >
                  {step.label}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Extra at-a-glance details */}
      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-200/70 text-[11px] text-slate-600">
        {tracker.pickup_otp_note && (
          <span className="inline-flex items-center gap-1 bg-blue-50 text-blue-700 px-2 py-0.5 rounded-md font-medium">
            <Clock size={11} />
            {tracker.pickup_otp_note}
          </span>
        )}
        {tracker.warehouse_name && (
          <span className="inline-flex items-center gap-1 bg-white border border-slate-200 px-2 py-0.5 rounded-md">
            Warehouse: <strong className="text-slate-800">{tracker.warehouse_name}</strong>
          </span>
        )}
        {tracker.refund_amount != null && (
          <span className="inline-flex items-center gap-1 bg-white border border-slate-200 px-2 py-0.5 rounded-md">
            Refund: <strong className="text-slate-800">${Number(tracker.refund_amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
          </span>
        )}
        {tracker.estimated_completion && (
          <span className="inline-flex items-center gap-1 bg-white border border-slate-200 px-2 py-0.5 rounded-md">
            ETA: <strong className="text-slate-800">{tracker.estimated_completion}</strong>
          </span>
        )}
      </div>

      {tracker.bottleneck_note && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-2 flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-900">
            <AlertCircle size={13} className="text-amber-600 shrink-0" />
            <span>Delay Alert: {tracker.bottleneck_note}</span>
          </div>
          {onQuickReply && (
            <div className="flex flex-wrap gap-1.5">
              {tracker.pickup_status !== 'Completed' && !tracker.warehouse_name && (
                <button
                  type="button"
                  onClick={() => onQuickReply(`Reschedule pickup for case ${tracker.case_id}`)}
                  className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-600 hover:bg-amber-700 text-white transition cursor-pointer"
                >
                  Reschedule Pickup
                </button>
              )}
              <button
                type="button"
                onClick={() => onQuickReply(`Escalate delay on case ${tracker.case_id} to a human agent`)}
                className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-white hover:bg-amber-100 text-amber-900 border border-amber-200 transition cursor-pointer"
              >
                Escalate Delay
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const EscalationTicketCard = ({ ticket }: { ticket: any }) => {
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedNotes, setSavedNotes] = useState<string[]>([]);
  const [error, setError] = useState('');

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = note.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError('');
    try {
      await addEscalationNote(ticket.escalation_id, trimmed);
      setSavedNotes((prev) => [...prev, trimmed]);
      setNote('');
    } catch (err: any) {
      setError(err?.message || 'Could not save note.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[11px] font-bold uppercase tracking-wider text-amber-800 bg-white border border-amber-200 px-2 py-0.5 rounded-md">
            Ticket {ticket.escalation_id}
          </span>
          <span className="text-[11px] font-semibold text-amber-900 bg-amber-100 px-2 py-0.5 rounded-full">
            {ticket.status || 'OPEN'}
          </span>
        </div>
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-800">
          <Clock size={12} />
          SLA: {ticket.expected_sla || 'Within 2 business hours'}
        </span>
      </div>
      {ticket.reason && (
        <p className="text-xs text-slate-700 leading-relaxed">
          <span className="font-semibold text-slate-800">Reason:</span> {ticket.reason}
        </p>
      )}
      {savedNotes.length > 0 && (
        <div className="flex flex-col gap-1 pt-1 border-t border-amber-200/70">
          {savedNotes.map((n, idx) => (
            <div key={idx} className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-2 py-1">
              Note added: {n}
            </div>
          ))}
        </div>
      )}
      <form onSubmit={handleSave} className="flex items-center gap-1.5 pt-1">
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value.slice(0, 500))}
          placeholder="Add a final note for the support agent..."
          className="flex-1 text-xs px-2.5 py-1.5 rounded-lg border border-amber-200 bg-white text-slate-800 placeholder-slate-400 focus:outline-none focus:border-blue-500"
        />
        <button
          type="submit"
          disabled={!note.trim() || saving}
          className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white transition cursor-pointer shrink-0"
        >
          {saving ? 'Saving...' : 'Save Note'}
        </button>
      </form>
      {error && <p className="text-[11px] text-rose-600">{error}</p>}
    </div>
  );
};

const getContextualChips = (message: any): string[] => {
  const txt = String(message?.text || '').toLowerCase();
  if (message?.liveUpdate) {
    return ['Track my return cases', 'Check my orders'];
  }
  if (Array.isArray(message?.caseTrackers) && message.caseTrackers.length > 0) {
    return ['Check my orders', 'Return policy', 'Escalate to human'];
  }
  if (/(?:reason for|why are you returning|return reason)/i.test(txt)) {
    return ['Damaged item', 'Wrong item received', 'Missing accessories', 'Size/fit issue'];
  }
  if (/(?:refund|replacement)/i.test(txt) && /\?/i.test(txt)) {
    return ['Refund', 'Replacement', 'Escalate to human'];
  }
  if (checkRequiresImageUpload(txt)) {
    return ['Escalate to human'];
  }
  if (/(?:not eligible|expired|window|already requested)/i.test(txt)) {
    return ['Check my orders', 'Track my return cases', 'Escalate to human'];
  }
  return ['Check my orders', 'Track my return cases', 'Return policy', 'Escalate to human'];
};

export const ChatMessage = memo(({ message, onRetry: _onRetry, onQuickReply, onResetSession: _onResetSession, onHome, onUploadPhotos, canEdit = false, onEdit, isLastMessage = false }: ChatMessageProps) => {
  const isUser = message.sender === 'user';
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.text || '');

  useEffect(() => {
    setEditDraft(message.text || '');
  }, [message.text]);

  // Render typing bubble
  if (message.isTyping) {
    return (
      <div className="flex gap-3 justify-start items-end animate-fade-in-up mb-4">
        <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-blue-600 text-white shrink-0 shadow-xs border border-blue-600">
          <Activity size={15} className="animate-pulse" />
        </div>
        <div className="bg-white text-slate-500 rounded-2xl rounded-bl-sm px-4 py-3 border border-slate-200/80 shadow-2xs flex items-center justify-center gap-1 min-w-[56px] h-[40px]">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-dot-1" />
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-dot-2" />
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-dot-3" />
        </div>
      </div>
    );
  }

  // If message has error status, gracefully render as normal message text without alert boxes or retry buttons
  if (message.status === 'error') {
    return null;
  }

  // Extract quick-reply options from AI messages
  const needsImageUpload = !isUser && checkRequiresImageUpload(message.text);
  const quickReplyOptions = needsImageUpload
    ? []
    : (Array.isArray(message.quickReplyOptions) && message.quickReplyOptions.length > 0)
      ? message.quickReplyOptions
      : ((!isUser && onQuickReply) ? extractQuickReplyOptions(message.text) : []);

  // Detect out-of-stock response — checks message.outOfStockCards OR parses message.text directly as fallback
  const getOutOfStockData = () => {
    if (isUser) return null;

    // Never parse as out-of-stock if productCards is present
    if (message.productCards && Array.isArray(message.productCards) && message.productCards.length > 0) {
      return null;
    }

    if (message.outOfStockCards && Array.isArray(message.outOfStockCards) && message.outOfStockCards.length > 0) {
      return {
        questionText: message.outOfStockQuestion || message.text || 'Your selected product is currently out of stock. Would you like a replacement, a refund, or to cancel the request?',
        products: message.outOfStockCards,
        options: message.outOfStockOptions || message.quickReplyOptions || (quickReplyOptions.length > 0 ? quickReplyOptions : null),
      };
    }

    const text = message.text || '';

    // Direct JSON string check
    if (text.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(text.trim());
        if (Array.isArray(parsed) && parsed.length > 0) {
          const first = parsed[0];
          if (first && (first.order_id || first.eligible_status || first.delivered_date || first.return_window_days)) {
            return null;
          }
          if (first && (first.stock_quantity !== undefined || /out\s*of\s*stock/i.test(text))) {
            return {
              questionText: 'Your selected product is currently out of stock. Would you like a replacement, a refund, or to cancel the request?',
              products: parsed,
              options: message.outOfStockOptions || message.quickReplyOptions || (quickReplyOptions.length > 0 ? quickReplyOptions : null),
            };
          }
        }
      } catch {}
    }

    // Embedded JSON array check
    const jsonMatch = text.match(/(\[\s*\{[\s\S]*\}\s*\])/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const first = parsed[0];
          // If this array contains order return items, NEVER treat it as out-of-stock!
          if (first && (first.order_id || first.eligible_status || first.delivered_date || first.return_window_days)) {
            return null;
          }
          if (first && (first.stock_quantity !== undefined || /out\s*of\s*stock/i.test(text))) {
            const qText = text.slice(0, text.indexOf(jsonMatch[1])).trim() ||
              'Your selected product is currently out of stock. Would you like a replacement, a refund, or to cancel the request?';
            return {
              questionText: qText,
              products: parsed,
              options: message.outOfStockOptions || message.quickReplyOptions || (quickReplyOptions.length > 0 ? quickReplyOptions : null),
            };
          }
        }
      } catch {}
    }

    return null;
  };

  const outOfStockData = getOutOfStockData();

  return (
    <div className={`flex gap-3 mb-4 select-text max-w-[85%] animate-fade-in-up ${isUser ? 'ml-auto justify-end flex-row-reverse' : 'justify-start'}`}>
      {/* Profile Avatar */}
      <div className={`flex items-center justify-center w-8 h-8 rounded-lg shrink-0 ${
        isUser
          ? 'bg-blue-600 text-white border border-blue-600 shadow-2xs'
          : 'bg-transparent overflow-hidden'
      }`}>
        {isUser ? <User size={15} /> : <img src={logo} alt="AI Logo" className="w-full h-full object-contain" />}
      </div>

      {/* Message Bubble Column */}
      <div className="flex flex-col gap-1 min-w-0 flex-1 max-w-full">

        {/* ── Product Carousel (highest priority for return product selection) ── */}
        {!isUser && message.productCards?.length > 0 ? (
          <ProductCarousel
            cards={message.productCards}
            questionText={message.text}
            options={message.outOfStockOptions || message.quickReplyOptions || null}
            onQuickReply={onQuickReply}
            onHome={onHome}
            messageId={message.id}
          />
        ) : !isUser && outOfStockData ? (
          /* ── Out-of-stock replacement card ── */
          <OutOfStockCard
            questionText={outOfStockData.questionText}
            products={outOfStockData.products}
            options={outOfStockData.options}
            onQuickReply={onQuickReply}
            onHome={onHome}
            messageId={message.id}
          />
        ) : (
          /* Actual Message Card — buttons are rendered INSIDE this card */
          <div className={`px-4 py-3 rounded-2xl border text-sm leading-relaxed ${
            isUser
              ? 'bg-blue-600 text-white border-blue-600 shadow-sm shadow-blue-600/15 rounded-tr-xs font-normal'
              : 'bg-white text-slate-800 border-slate-200/90 shadow-2xs rounded-tl-xs'
          }`}>
            {isUser ? (
              <div className="flex flex-col gap-2">
                {message.images && message.images.length > 1 ? (
                  <div className="flex flex-wrap gap-2 max-w-sm">
                    {message.images.map((imgSrc, imgIdx) => {
                      const slotLabel = imgIdx === 0 ? 'Front' : imgIdx === 1 ? 'Back' : 'Damage';
                      return (
                        <div key={imgIdx} className="relative overflow-hidden rounded-xl border border-slate-700 bg-black/40">
                          <div
                            className="w-28 h-28 bg-contain bg-center bg-no-repeat cursor-pointer hover:opacity-95 transition"
                            style={{ backgroundImage: `url("${imgSrc}")` }}
                            onClick={() => window.open(imgSrc, '_blank')}
                            role="img"
                            aria-label={`User photo ${imgIdx + 1} (${slotLabel})`}
                          />
                          <span className="absolute bottom-1 left-1 px-1.5 py-0.5 bg-black/80 text-[10px] font-bold rounded text-white flex items-center gap-1">
                            <span>#{imgIdx + 1}</span>
                            <span className="text-slate-300 font-normal">({slotLabel})</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : message.image ? (
                  <div className="overflow-hidden rounded-xl border border-slate-800 bg-black/40 max-w-sm">
                    <div
                      className="w-64 h-56 bg-contain bg-center bg-no-repeat cursor-pointer hover:opacity-95 transition"
                      style={{ backgroundImage: `url("${message.image}")` }}
                      onClick={() => window.open(message.image, '_blank')}
                      role="img"
                      aria-label="User uploaded photo"
                    />
                  </div>
                ) : null}
                {isEditing ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const trimmed = editDraft.trim();
                      if (!trimmed || !onEdit) return;
                      setIsEditing(false);
                      onEdit(trimmed);
                    }}
                    className="flex flex-col gap-2 min-w-[220px]"
                  >
                    <textarea
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      rows={2}
                      className="w-full rounded-xl bg-white/95 text-slate-900 text-sm px-3 py-2 border border-blue-200 focus:outline-none focus:ring-2 focus:ring-blue-300 resize-none"
                      autoFocus
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setIsEditing(false);
                          setEditDraft(message.text || '');
                        }}
                        className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-700/60 hover:bg-blue-700 text-white transition cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={!editDraft.trim()}
                        className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-white text-blue-600 hover:bg-blue-50 disabled:opacity-50 transition cursor-pointer"
                      >
                        Save &amp; Resend
                      </button>
                    </div>
                  </form>
                ) : (
                  message.text && (
                    <p className="whitespace-pre-wrap leading-relaxed text-[14px]">{message.text}</p>
                  )
                )}
              </div>
            ) : (
              <>
                {/* Live status update banner (from delivery / warehouse / QC / accountant portals or delay monitor) */}
                {message.liveUpdate && (() => {
                  const isDelay = String(message.liveUpdate.event_type || '').startsWith('DELAY_');
                  return (
                    <div className={`mb-2.5 rounded-xl border px-3 py-2 flex flex-col gap-1.5 ${isDelay ? 'border-amber-200 bg-amber-50/80' : 'border-blue-200 bg-blue-50/70'}`}>
                      <div className="flex items-start gap-2">
                        {isDelay ? (
                          <AlertCircle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                        ) : (
                          <Bell size={15} className="text-blue-600 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className={`text-xs font-bold ${isDelay ? 'text-amber-900' : 'text-blue-900'}`}>
                              {message.liveUpdate.title}
                            </span>
                            {message.liveUpdate.case_id && (
                              <span className={`text-[10px] font-semibold bg-white border px-1.5 py-0.5 rounded ${isDelay ? 'border-amber-200 text-amber-800' : 'border-blue-200 text-blue-700'}`}>
                                {message.liveUpdate.case_id}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      {isDelay && onQuickReply && (
                        <div className="flex flex-wrap gap-1.5 pl-5">
                          {message.liveUpdate.event_type === 'DELAY_PICKUP' && (
                            <button
                              type="button"
                              onClick={() => onQuickReply(`Reschedule pickup for case ${message.liveUpdate.case_id}`)}
                              className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-600 hover:bg-amber-700 text-white transition cursor-pointer"
                            >
                              Reschedule Pickup
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onQuickReply(`Escalate delay on case ${message.liveUpdate.case_id} to a human agent`)}
                            className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-white hover:bg-amber-100 text-amber-900 border border-amber-200 transition cursor-pointer"
                          >
                            Escalate to Human
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })()}

                <RenderFormattedMessage
                  text={
                    quickReplyOptions.length > 0
                      ? /(?:reason for (?:the |your )?return|let me know the reason|share the reason)/i.test(message.text)
                        ? message.text.replace(/\s*\((?:for example[^)]*|such as[^)]*|e\.g\.?[^)]*)\)/gi, '')
                        : stripBulletSection(message.text)
                      : message.text
                  }
                />

                {/* Status update timeline cards — shown only when user asks about their refund/return status */}
                {Array.isArray(message.liveUpdates) && message.liveUpdates.length > 0 && (
                  <div className="mt-3 flex flex-col gap-2.5">
                    {message.liveUpdates.map((u: any, idx: number) => (
                      <div key={u.id || idx} className="rounded-xl border border-blue-200 bg-blue-50/70 px-3 py-2.5">
                        <div className="flex items-start gap-2">
                          <Bell size={15} className="text-blue-600 shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold text-blue-900">{u.title}</span>
                              {u.case_id && (
                                <span className="text-[10px] font-semibold bg-white border border-blue-200 text-blue-700 px-1.5 py-0.5 rounded">
                                  {u.case_id}
                                </span>
                              )}
                            </div>
                            {u.message && (
                              <p className="mt-1 text-xs text-slate-700 leading-relaxed">{u.message}</p>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Visual Return & Refund Tracker Cards */}
                {Array.isArray(message.caseTrackers) && message.caseTrackers.length > 0 && (
                  <div className="mt-3 flex flex-col gap-2.5">
                    {message.caseTrackers.map((tracker: any, idx: number) => (
                      <ReturnTrackerCard key={tracker.case_id || idx} tracker={tracker} onQuickReply={onQuickReply} />
                    ))}
                  </div>
                )}

                {/* Escalation Ticket Card */}
                {message.escalationTicket?.escalation_id && (
                  <EscalationTicketCard ticket={message.escalationTicket} />
                )}

                {/* Inline product confirm card — shown when agent presents the last order */}
                {message.productConfirmCard && (
                  <InlineProductCard card={message.productConfirmCard} />
                )}

                {/* Recommended / Replacement Alternative products strip */}
                {Array.isArray(message.recommendedProducts) && message.recommendedProducts.length > 0 && (() => {
                  const isReplacementAlts = /out of stock|alternative|equivalent|variant|replace with|direct replacement|instant store credit/i.test(message.text || '');
                  return (
                    <div className="mt-3 pt-3 border-t border-slate-100">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                        {isReplacementAlts ? 'In-Stock Replacement Alternatives (Click to Choose)' : 'Trending Products You Might Like'}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        {message.recommendedProducts.map((prod, idx) => {
                          const imgSrc = cleanImageUrl(prod.image_url || '');
                          const canSelect = isReplacementAlts && Boolean(onQuickReply) && !message.isClicked;
                          const Tag: any = canSelect ? 'button' : 'div';
                          return (
                            <Tag
                              key={`${prod.product_id || idx}`}
                              {...(canSelect
                                ? {
                                    type: 'button',
                                    onClick: () => onQuickReply(`Replace with ${prod.product_name}`, null, prod.product_id || null),
                                  }
                                : {})}
                              className={`rounded-xl border border-slate-200/80 bg-slate-50/70 p-2 flex flex-col items-center text-center gap-1.5 ${
                                canSelect
                                  ? 'hover:border-blue-500 hover:bg-blue-50/40 hover:shadow-sm transition cursor-pointer'
                                  : ''
                              }`}
                            >
                              {imgSrc ? (
                                <img
                                  src={imgSrc}
                                  alt={prod.product_name}
                                  className="w-full h-24 object-contain rounded-lg bg-white p-1"
                                />
                              ) : (
                                <div className="w-full h-24 rounded-lg bg-white flex items-center justify-center text-slate-300">
                                  <Package size={24} />
                                </div>
                              )}
                              <span className="text-xs font-semibold text-slate-800 line-clamp-2">
                                {prod.product_name}
                              </span>
                            </Tag>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* Inline 3-Slot Verification Photo Upload Card */}
                {!message.isClicked && checkRequiresImageUpload(message.text) && (
                  <div className="mt-3">
                    <ThreeSlotUpload
                      onSubmit={(imgs, noteText, labeled) => {
                        if (onUploadPhotos) onUploadPhotos(imgs, noteText, labeled);
                        else if (onQuickReply) onQuickReply(noteText, imgs, null, labeled);
                      }}
                      compact
                    />
                  </div>
                )}
              </>
            )}

            {/* Quick-reply buttons rendered INSIDE the bubble, below the message text */}
            {quickReplyOptions.length > 0 ? (
              <QuickReplyButtons
                options={quickReplyOptions}
                showOtherInput={/(?:reason for (?:the |your )?return|let me know the reason|share the reason)/i.test(message.text)}
                onQuickReply={(choice) => {
                  const cardProdId = message.productConfirmCard?.product_id || null;
                  if (message.productConfirmCard?.product_name && /replace|yes|confirm/i.test(choice)) {
                    if (!choice.toLowerCase().includes(message.productConfirmCard.product_name.toLowerCase())) {
                      onQuickReply(`${choice} - ${message.productConfirmCard.product_name}`, null, cardProdId);
                      return;
                    }
                  }
                  onQuickReply(choice, null, cardProdId);
                }}
                onHome={onHome}
                messageId={message.id}
              />
            ) : (
              !isUser && (
                <>
                  {isLastMessage && onQuickReply && !message.isClicked && (
                    <div className="flex flex-wrap gap-1.5 mt-3 pt-2.5 border-t border-slate-100">
                      {getContextualChips(message).map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          onClick={() => onQuickReply(chip)}
                          className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-50 hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200 hover:border-blue-200 transition cursor-pointer"
                        >
                          {chip}
                        </button>
                      ))}
                    </div>
                  )}
                  {onHome && (
                    <div className="flex flex-col mt-3 border-t border-slate-100 overflow-hidden rounded-b-xl -mb-3 -mx-4">
                      <button
                        id={`quick-reply-home-${message.id}`}
                        onClick={onHome}
                        className="w-full py-3 px-4 text-sm font-semibold text-center select-none bg-white text-slate-800 hover:bg-blue-50/60 hover:text-blue-600 cursor-pointer flex items-center justify-center gap-2 transition-all duration-200 border-t border-slate-100"
                      >
                        <Home size={15} className="text-blue-600" />
                        <span>Home</span>
                      </button>
                    </div>
                  )}
                </>
              )
            )}
          </div>
        )}

        {/* Timestamp and Source metadata */}
        <div className={`flex items-center gap-1.5 px-1 mt-0.5 text-[10px] text-slate-400 font-semibold ${isUser ? 'justify-end' : 'justify-start'}`}>
          {isUser && canEdit && onEdit && !isEditing && (
            <button
              type="button"
              onClick={() => {
                setEditDraft(message.text || '');
                setIsEditing(true);
              }}
              className="inline-flex items-center gap-1 text-slate-400 hover:text-blue-600 transition cursor-pointer mr-1"
              title="Edit last message"
            >
              <Pencil size={10} />
              <span>Edit</span>
            </button>
          )}
          <span>{formatTime(message.timestamp)}</span>
          {!isUser && message.source && (
            <>
              <span>•</span>
              <span className={`px-1 rounded uppercase tracking-wider text-[8px] ${
                message.source === 'api'
                  ? 'bg-slate-100 text-slate-500 border border-slate-200'
                  : 'bg-slate-100 text-slate-500 border border-slate-200/50'
              }`}>
                {message.source}
              </span>
            </>
          )}
          {isUser && message.status === 'sending' && (
            <span className="text-slate-300 animate-pulse font-medium">Sending...</span>
          )}
        </div>
      </div>
    </div>
  );
});
