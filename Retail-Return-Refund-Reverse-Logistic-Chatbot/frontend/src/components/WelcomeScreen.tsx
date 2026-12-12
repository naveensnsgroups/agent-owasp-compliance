import { useState, useEffect } from 'react';
import {
  ArrowRight,
  PackageOpen,
  AlertOctagon,
  ArrowLeftRight,
  TrendingDown,
  RefreshCcw,
  FileText,
  Clock,
} from 'lucide-react';
import logo from '../assets/square_logo_black.png';
import { getPopularQuestions } from '../services/api';

const DEFAULT_PROMPTS = [
  {
    text: 'I want to return my product',
    description: 'Generate prepaid labels and check returns policy.',
    kind: 'return',
  },
  {
    text: 'My product was damaged',
    description: 'Report shipping damage and get a replacement.',
    kind: 'damaged',
  },
  {
    text: 'I received the wrong item',
    description: 'Report order packing error to dispatch correct item.',
    kind: 'wrong_item',
  },
  {
    text: 'I received the scratch item',
    description: 'Report product scratch issue and get a replacement.',
    kind: 'scratch',
  },
  {
    text: 'I want a replacement',
    description: 'Exchange item for a new one or store credit.',
    kind: 'replacement',
  },
];

const iconForKind = (kind?: string) => {
  switch (kind) {
    case 'damaged':
      return <AlertOctagon className="text-blue-600" size={20} />;
    case 'wrong_item':
      return <ArrowLeftRight className="text-blue-600" size={20} />;
    case 'scratch':
      return <TrendingDown className="text-blue-600" size={20} />;
    case 'replacement':
      return <RefreshCcw className="text-blue-600" size={20} />;
    case 'policy':
      return <FileText className="text-blue-600" size={20} />;
    case 'status':
      return <Clock className="text-blue-600" size={20} />;
    default:
      return <PackageOpen className="text-blue-600" size={20} />;
  }
};

export const WelcomeScreen = ({ onSelectPrompt }) => {
  const [suggestedPrompts, setSuggestedPrompts] = useState(DEFAULT_PROMPTS);

  useEffect(() => {
    let active = true;
    getPopularQuestions()
      .then((questions) => {
        if (active && Array.isArray(questions) && questions.length > 0) {
          setSuggestedPrompts(questions);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="flex-1 flex flex-col justify-start items-center px-6 pt-0 pb-12 max-w-4xl mx-auto text-center select-none">
      {/* Visual Indicator */}
      <div className="mb-6 flex items-center justify-center">
        <img src={logo} alt="SNS Square Logo" className="h-16 w-auto object-contain" />
      </div>

      <h2 className="text-2xl md:text-3xl font-extrabold text-slate-900 tracking-tight leading-tight mb-1">
        Hey, I am <span className="text-blue-600 font-black">RIA</span>
      </h2>
      <p className="text-slate-500 text-sm max-w-md mb-8">
        Welcome to the <span className="font-semibold text-blue-600">Return &amp; Refund Portal</span>. I am your Return &amp; Refund Chat Assistant. Tell me, How can I assist you?
      </p>

      {/* Suggested Prompts Grid — dynamically populated from most frequently asked customer questions */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 w-full text-left">
        {suggestedPrompts.map((prompt, idx) => (
          <button
            key={prompt.text || idx}
            onClick={() => onSelectPrompt(prompt.text)}
            className="flex items-start gap-4 p-4 rounded-2xl border text-left bg-white border-slate-200/90 hover:border-blue-500 hover:shadow-md hover:shadow-blue-500/5 shadow-2xs transition-all duration-200 hover:-translate-y-0.5 active:scale-[0.99] cursor-pointer group"
          >
            <div className="p-2.5 rounded-xl bg-blue-50/80 border border-blue-100/70 shrink-0">
              {iconForKind(prompt.kind)}
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1 group-hover:text-blue-600 transition-colors">
                {prompt.text}
                <ArrowRight size={14} className="opacity-0 -translate-x-1 group-hover:opacity-100 group-hover:translate-x-0 transition-all duration-200 text-blue-600" />
              </h3>
              <p className="text-xs text-slate-500 mt-1 line-clamp-2 leading-relaxed">
                {prompt.description}
              </p>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
};
