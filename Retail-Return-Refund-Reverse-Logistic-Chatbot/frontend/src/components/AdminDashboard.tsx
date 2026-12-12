import { useState, useEffect, useCallback } from 'react';
import {
  ShieldCheck, LayoutDashboard, Plus, Search,
  Edit2, ToggleLeft, ToggleRight, X,
  CheckCircle, AlertCircle, Loader2, LogOut,
  Clock, Calendar, RefreshCw, Globe, Building2, ArrowRight, Info,
  AlertTriangle, MessageSquare, Mail, User, Send,
} from 'lucide-react';
import {
  fetchPolicyRules,
  fetchVendorsForRules,
  createPolicyRule,
  updatePolicyRule,
  fetchEscalations,
  updateEscalation,
  fetchAdminConversations,
  fetchAdminConversationDetail,
} from '../services/api';
import logo from '../assets/square_logo_black.png';

// ── Constants ─────────────────────────────────────────────────────────────────
const ALL_CONDITIONS = [
  'DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'SIZE_ISSUE',
  'NOT_AS_EXPECTED', 'SCRATCH_ITEM', 'MISSING_PARTS', 'EXPIRED',
];

const CATEGORY_CONDITIONS = {
  Fashion: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'SIZE_ISSUE', 'NOT_AS_EXPECTED'],
  Footwear: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'SIZE_ISSUE', 'NOT_AS_EXPECTED'],
  Electronics: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'SCRATCH_ITEM', 'MISSING_PARTS'],
  'Home Appliances': ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'SCRATCH_ITEM', 'MISSING_PARTS'],
  Beauty: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'EXPIRED'],
  Grocery: ['DAMAGED', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'EXPIRED'],
};

const DEFAULT_CATEGORY_TEMPLATES: Record<string, Partial<ReturnType<typeof emptyRule>>> = {
  Fashion: {
    policy_name: 'Fashion Return Policy',
    return_window_days: 14,
    seal_requirement: 'ORIGINAL_PACKAGING',
    allowed_conditions: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'SIZE_ISSUE', 'NOT_AS_EXPECTED'],
    packaging_required: true,
    accessories_required: false,
    refund_allowed: true,
    replacement_allowed: true,
    exchange_allowed: true,
    high_risk_requires_manual_review: false,
  },
  Footwear: {
    policy_name: 'Footwear Return Policy',
    return_window_days: 14,
    seal_requirement: 'ORIGINAL_PACKAGING',
    allowed_conditions: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'SIZE_ISSUE', 'NOT_AS_EXPECTED'],
    packaging_required: true,
    accessories_required: false,
    refund_allowed: true,
    replacement_allowed: true,
    exchange_allowed: true,
    high_risk_requires_manual_review: false,
  },
  Electronics: {
    policy_name: 'Electronics Return Policy',
    return_window_days: 7,
    seal_requirement: 'ORIGINAL_SEAL',
    allowed_conditions: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'SCRATCH_ITEM', 'MISSING_PARTS'],
    packaging_required: true,
    accessories_required: true,
    refund_allowed: true,
    replacement_allowed: true,
    exchange_allowed: false,
    high_risk_requires_manual_review: true,
  },
  'Home Appliances': {
    policy_name: 'Home Appliances Return Policy',
    return_window_days: 10,
    seal_requirement: 'ORIGINAL_PACKAGING',
    allowed_conditions: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'SCRATCH_ITEM', 'MISSING_PARTS'],
    packaging_required: true,
    accessories_required: true,
    refund_allowed: true,
    replacement_allowed: true,
    exchange_allowed: false,
    high_risk_requires_manual_review: true,
  },
  Beauty: {
    policy_name: 'Beauty Return Policy',
    return_window_days: 7,
    seal_requirement: 'ORIGINAL_SEAL',
    allowed_conditions: ['DAMAGED', 'DEFECTIVE', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'EXPIRED'],
    packaging_required: true,
    accessories_required: false,
    refund_allowed: true,
    replacement_allowed: true,
    exchange_allowed: false,
    high_risk_requires_manual_review: false,
  },
  Grocery: {
    policy_name: 'Grocery Return Policy',
    return_window_days: 2,
    seal_requirement: 'ORIGINAL_SEAL',
    allowed_conditions: ['DAMAGED', 'WRONG_ITEM', 'NOT_AS_EXPECTED', 'EXPIRED'],
    packaging_required: false,
    accessories_required: false,
    refund_allowed: true,
    replacement_allowed: true,
    exchange_allowed: false,
    high_risk_requires_manual_review: false,
  },
};

const KNOWN_CATEGORIES = Object.keys(CATEGORY_CONDITIONS);
const SEAL_OPTIONS = ['ORIGINAL_SEAL', 'ORIGINAL_PACKAGING', 'ANY_PACKAGING', 'NONE', ''];
const ESCALATION_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED'];

const categoryColors = {
  Footwear: 'bg-orange-100 text-orange-700',
  Electronics: 'bg-blue-100 text-blue-700',
  Grocery: 'bg-green-100 text-green-700',
  Fashion: 'bg-pink-100 text-pink-700',
  'Home Appliances': 'bg-purple-100 text-purple-700',
  Beauty: 'bg-rose-100 text-rose-700',
  default: 'bg-slate-100 text-slate-700',
};
const catColor = (cat) => categoryColors[cat] || categoryColors.default;

const escalationStatusStyle = (status) => {
  if (status === 'RESOLVED') return 'bg-emerald-100 text-emerald-700 border-emerald-200';
  if (status === 'IN_PROGRESS') return 'bg-amber-100 text-amber-700 border-amber-200';
  return 'bg-rose-100 text-rose-700 border-rose-200';
};

const emptyRule = (ruleType = 'COMMON') => ({
  rule_type: ruleType,
  vendor_id: '',
  vendor_name: '',
  policy_name: '',
  category: '',
  return_window_days: 7,
  allowed_conditions: ['DAMAGED', 'DEFECTIVE'],
  seal_requirement: 'ORIGINAL_PACKAGING',
  packaging_required: true,
  accessories_required: false,
  refund_allowed: true,
  replacement_allowed: true,
  exchange_allowed: false,
  high_risk_requires_manual_review: false,
  active: true,
});

// ── Helpers ───────────────────────────────────────────────────────────────────
const StatCard = ({ icon: Icon, label, value, color }) => (
  <div className={`rounded-2xl p-5 flex items-center gap-4 shadow-sm border ${color}`}>
    <div className="p-2.5 rounded-xl bg-white/60"><Icon size={20} /></div>
    <div>
      <p className="text-xs font-medium opacity-70">{label}</p>
      <p className="text-2xl font-bold">{value}</p>
    </div>
  </div>
);

const Toggle = ({ value, onChange, label }) => (
  <label className="flex items-center gap-2 cursor-pointer select-none">
    <button
      type="button"
      onClick={() => onChange(!value)}
      className={`relative inline-flex h-5 w-9 rounded-full transition-colors duration-200 ${value ? 'bg-indigo-500' : 'bg-slate-300'}`}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform duration-200 ${value ? 'translate-x-4' : 'translate-x-0.5'}`} />
    </button>
    <span className="text-xs text-slate-700">{label}</span>
  </label>
);

// ── Rule Modal ────────────────────────────────────────────────────────────────
const RuleModal = ({ rule: initial, onSave, onClose, isNew, vendors = [], existingRules = [] }) => {
  const [form, setForm] = useState(() => ({ ...emptyRule(), ...(initial || {}) }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [customCond, setCustomCond] = useState('');
  const [ruleMode, setRuleMode] = useState<'default' | 'customize'>(isNew ? 'default' : 'customize');
  const [showPreview, setShowPreview] = useState(false);

  const categoryOptions = Array.from(
    new Set([
      ...KNOWN_CATEGORIES,
      ...existingRules.map((r) => r.category).filter(Boolean),
      ...(form.category ? [form.category] : []),
    ])
  );

  const policyNameOptions = Array.from(
    new Set([
      ...KNOWN_CATEGORIES.map((c) => `${c} Return Policy`),
      ...existingRules.map((r) => r.policy_name).filter(Boolean),
      ...(form.policy_name ? [form.policy_name] : []),
    ])
  );

  const set = (key, val) => setForm((f) => ({ ...f, [key]: val }));

  const validConditionsForCategory = CATEGORY_CONDITIONS[form.category?.trim()] || ALL_CONDITIONS;

  const getDefaultTemplateForCategory = (cat: string) => {
    const commonMatch = existingRules.find(
      (r) => r.rule_type === 'COMMON' && String(r.category || '').toLowerCase() === cat.trim().toLowerCase()
    );
    if (commonMatch) {
      return {
        policy_name: commonMatch.policy_name || `${cat} Return Policy`,
        return_window_days: Number(commonMatch.return_window_days ?? 7),
        seal_requirement: commonMatch.seal_requirement ?? 'ORIGINAL_PACKAGING',
        allowed_conditions: Array.isArray(commonMatch.allowed_conditions) ? [...commonMatch.allowed_conditions] : ['DAMAGED', 'DEFECTIVE'],
        packaging_required: Boolean(commonMatch.packaging_required),
        accessories_required: Boolean(commonMatch.accessories_required),
        refund_allowed: Boolean(commonMatch.refund_allowed),
        replacement_allowed: Boolean(commonMatch.replacement_allowed),
        exchange_allowed: Boolean(commonMatch.exchange_allowed),
        high_risk_requires_manual_review: Boolean(commonMatch.high_risk_requires_manual_review),
      };
    }
    return DEFAULT_CATEGORY_TEMPLATES[cat.trim()] || null;
  };

  const applyTemplateForCategory = (newCategory: string, forceTemplate = false) => {
    const tpl = getDefaultTemplateForCategory(newCategory);
    const valid = CATEGORY_CONDITIONS[newCategory.trim()];
    setForm((f) => {
      if ((ruleMode === 'default' || forceTemplate) && tpl) {
        return {
          ...f,
          category: newCategory,
          ...tpl,
        };
      }
      return {
        ...f,
        category: newCategory,
        allowed_conditions: valid
          ? (f.allowed_conditions || []).filter((c) => valid.includes(c))
          : (f.allowed_conditions || []),
      };
    });
  };

  const handleCategoryChange = (newCategory) => {
    applyTemplateForCategory(newCategory, false);
  };

  const handlePolicyNameSelect = (name: string) => {
    set('policy_name', name);
    if (ruleMode === 'default' && name) {
      const matchedCat = KNOWN_CATEGORIES.find((c) => name.toLowerCase().startsWith(c.toLowerCase()));
      if (matchedCat) {
        const tpl = getDefaultTemplateForCategory(matchedCat);
        if (tpl) {
          setForm((f) => ({ ...f, ...tpl, policy_name: name, category: matchedCat }));
        }
      }
    }
  };

  const handleVendorSelect = (vendorId) => {
    const v = vendors.find((x) => x.vendor_id === vendorId);
    setForm((f) => ({
      ...f,
      vendor_id: vendorId,
      vendor_name: v?.vendor_name || '',
    }));
  };

  const toggleCond = (cond) => {
    setForm((f) => ({
      ...f,
      allowed_conditions: (f.allowed_conditions || []).includes(cond)
        ? f.allowed_conditions.filter((c) => c !== cond)
        : [...(f.allowed_conditions || []), cond],
    }));
  };

  const addCustomCond = () => {
    const c = customCond.trim().toUpperCase().replace(/\s+/g, '_');
    if (c && !(form.allowed_conditions || []).includes(c)) {
      set('allowed_conditions', [...(form.allowed_conditions || []), c]);
    }
    setCustomCond('');
  };

  const validateForm = () => {
    setError('');
    if (!form.policy_name.trim()) return setError('Policy name is required.'), false;
    if (!form.category.trim()) return setError('Category is required.'), false;
    if (form.rule_type === 'VENDOR' && !form.vendor_id) return setError('Select a vendor for VENDOR rules.'), false;
    if ((form.allowed_conditions || []).length === 0) return setError('Select at least one allowed return condition.'), false;
    if (form.return_window_days === '' || Number(form.return_window_days) < 0) {
      return setError('Return window must be 0 or more days.'), false;
    }
    return true;
  };

  const handlePreview = (e) => {
    e.preventDefault();
    if (validateForm()) setShowPreview(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!validateForm()) return;
    setSaving(true);
    try {
      await onSave(form);
    } catch (err) {
      setError(err.message || 'Failed to save.');
    } finally {
      setSaving(false);
    }
  };

  const isVendor = form.rule_type === 'VENDOR';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-white rounded-3xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <div className={`p-1.5 rounded-lg ${isVendor ? 'bg-amber-100' : 'bg-indigo-100'}`}>
              {isVendor ? <Building2 size={16} className="text-amber-600" /> : <Globe size={16} className="text-indigo-600" />}
            </div>
            <h2 className="font-semibold text-slate-900 text-sm">
              {isNew ? `Create ${isVendor ? 'Vendor' : 'Common'} Policy Rule` : `Edit Policy Rule (${form.policy_rule_id || ''})`}
            </h2>
          </div>
          <button onClick={onClose} className="p-1.5 hover:bg-slate-100 rounded-lg transition cursor-pointer text-slate-500">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="overflow-y-auto flex-1 px-6 py-5 flex flex-col gap-5">
          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl px-3 py-2.5">
              <AlertCircle size={13} className="mt-0.5 shrink-0" />{error}
            </div>
          )}

          {showPreview ? (
            <div className="flex flex-col gap-4">
              <div className="rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${isVendor ? 'bg-amber-100 text-amber-800' : 'bg-indigo-100 text-indigo-800'}`}>
                      {isVendor ? `Vendor-Specific · ${form.vendor_name || form.vendor_id}` : 'Common (Fallback)'}
                    </span>
                    <h3 className="text-base font-bold text-slate-900 mt-1">{form.policy_name}</h3>
                    <p className="text-xs text-slate-600">Category: <strong>{form.category}</strong></p>
                  </div>
                  <div className="text-right">
                    <div className="text-xs text-slate-500">Return Window</div>
                    <div className="text-lg font-extrabold text-indigo-700">{form.return_window_days} days</div>
                  </div>
                </div>

                <div className="border-t border-indigo-100 pt-3 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <span className="text-slate-500">Seal Requirement:</span>{' '}
                    <strong className="text-slate-800">{form.seal_requirement || 'None'}</strong>
                  </div>
                  <div>
                    <span className="text-slate-500">Status:</span>{' '}
                    <strong className={form.active ? 'text-emerald-700' : 'text-slate-500'}>
                      {form.active ? 'Active' : 'Inactive'}
                    </strong>
                  </div>
                </div>

                <div>
                  <div className="text-xs font-semibold text-slate-700 mb-1.5">Allowed Return Conditions</div>
                  <div className="flex flex-wrap gap-1.5">
                    {(form.allowed_conditions || []).map((c) => (
                      <span key={c} className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-white border border-indigo-200 text-indigo-700">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1 text-xs text-slate-700">
                  <div>Refund Allowed: <strong>{form.refund_allowed ? 'Yes' : 'No'}</strong></div>
                  <div>Replacement Allowed: <strong>{form.replacement_allowed ? 'Yes' : 'No'}</strong></div>
                  <div>Exchange Allowed: <strong>{form.exchange_allowed ? 'Yes' : 'No'}</strong></div>
                  <div>Packaging Required: <strong>{form.packaging_required ? 'Yes' : 'No'}</strong></div>
                  <div>Accessories Required: <strong>{form.accessories_required ? 'Yes' : 'No'}</strong></div>
                  <div>High-Risk Manual Review: <strong>{form.high_risk_requires_manual_review ? 'Yes' : 'No'}</strong></div>
                </div>
              </div>
              <p className="text-xs text-slate-500">
                Review the policy details above. Click <strong>Confirm &amp; Add Policy</strong> to apply this rule to {isVendor ? `${form.vendor_name || form.vendor_id}'s` : 'storewide'} products, or <strong>Back to Customize</strong> to edit.
              </p>
            </div>
          ) : (
            <>
              {isNew && (
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-semibold text-slate-700">Rule Setup Mode</label>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRuleMode('default');
                        if (form.category) applyTemplateForCategory(form.category, true);
                      }}
                      className={`flex-1 px-3 py-2 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                        ruleMode === 'default'
                          ? 'bg-emerald-50 border-emerald-400 text-emerald-700'
                          : 'bg-slate-50 border-slate-200 text-slate-600 hover:border-slate-400'
                      }`}
                    >
                      Use Default Pre-filled Rule
                    </button>
                    <button
                      type="button"
                      onClick={() => setRuleMode('customize')}
                      className={`flex-1 px-3 py-2 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                        ruleMode === 'customize'
                          ? 'bg-indigo-50 border-indigo-400 text-indigo-700'
                          : 'bg-slate-50 border-slate-200 text-slate-600 hover:border-slate-400'
                      }`}
                    >
                      Customize Rule
                    </button>
                  </div>
                </div>
              )}

          {isNew && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Rule Type</label>
              <div className="flex gap-2">
                {['COMMON', 'VENDOR'].map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => set('rule_type', t)}
                    className={`flex items-center gap-2 px-4 py-2 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                      form.rule_type === t
                        ? t === 'VENDOR' ? 'bg-amber-50 border-amber-400 text-amber-700' : 'bg-indigo-50 border-indigo-400 text-indigo-700'
                        : 'bg-slate-50 border-slate-200 text-slate-500 hover:border-slate-400'
                    }`}
                  >
                    {t === 'COMMON' ? <Globe size={13} /> : <Building2 size={13} />}
                    {t === 'COMMON' ? 'Common (Fallback)' : 'Vendor-Specific'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {isVendor && (
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Vendor *</label>
              <select
                value={form.vendor_id || ''}
                onChange={(e) => handleVendorSelect(e.target.value)}
                className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-amber-400 text-slate-900"
              >
                <option value="">— Select vendor —</option>
                {vendors.map((v) => (
                  <option key={v.vendor_id} value={v.vendor_id}>
                    {v.vendor_name} ({v.vendor_id}) {v.city ? `· ${v.city}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Row 1 */}
          <div className="grid grid-cols-2 gap-4">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Policy Name *</label>
              {ruleMode === 'customize' ? (
                <input
                  list="policy-name-suggestions"
                  value={form.policy_name || ''}
                  onChange={(e) => set('policy_name', e.target.value)}
                  placeholder="Enter or select policy name..."
                  className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900 placeholder:text-slate-400"
                />
              ) : (
                <select
                  value={form.policy_name || ''}
                  onChange={(e) => handlePolicyNameSelect(e.target.value)}
                  className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900"
                >
                  <option value="">— Select policy name —</option>
                  {policyNameOptions.map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
              )}
              <datalist id="policy-name-suggestions">
                {policyNameOptions.map((name) => <option key={name} value={name} />)}
              </datalist>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Category *</label>
              <select
                value={form.category || ''}
                onChange={(e) => handleCategoryChange(e.target.value)}
                className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900"
              >
                <option value="">— Select category —</option>
                {categoryOptions.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Row 2 */}
          <div className="grid grid-cols-2 gap-4">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Return Window (days) *</label>
              <input
                type="number"
                min={0}
                max={3650}
                value={form.return_window_days}
                onChange={(e) => set('return_window_days', Number(e.target.value))}
                className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Seal Requirement</label>
              <select
                value={form.seal_requirement || ''}
                onChange={(e) => set('seal_requirement', e.target.value)}
                className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900"
              >
                {SEAL_OPTIONS.map((s) => (
                  <option key={s || 'empty'} value={s}>{s || '— None specified —'}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Conditions */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-700">Allowed Return Conditions</label>
              {CATEGORY_CONDITIONS[form.category?.trim()] && (
                <span className="text-[11px] text-indigo-600 font-medium">
                  Filtered for {form.category.trim()}
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {validConditionsForCategory.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => toggleCond(c)}
                  className={`text-xs px-3 py-1.5 rounded-full border font-medium transition cursor-pointer ${
                    (form.allowed_conditions || []).includes(c)
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:border-indigo-300'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
            <div className="flex gap-2 mt-1">
              <input
                value={customCond}
                onChange={(e) => setCustomCond(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomCond(); } }}
                placeholder="Enter custom condition manually (e.g. WATER_DAMAGE)…"
                className="text-xs border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 text-slate-900 placeholder:text-slate-400 flex-1"
              />
              <button
                type="button"
                onClick={addCustomCond}
                className="text-xs font-semibold bg-blue-50 hover:bg-blue-100 text-blue-700 px-3.5 py-2 rounded-xl border border-blue-200 transition cursor-pointer"
              >
                Add
              </button>
            </div>
            {(form.allowed_conditions || []).filter((c) => !validConditionsForCategory.includes(c)).length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-1">
                {form.allowed_conditions.filter((c) => !validConditionsForCategory.includes(c)).map((c) => (
                  <span key={c} className="inline-flex items-center gap-1 text-xs px-3 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200 font-medium">
                    {c}
                    <button type="button" onClick={() => toggleCond(c)} className="hover:text-red-600 cursor-pointer ml-0.5">×</button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Boolean Toggles */}
          <div className="grid grid-cols-2 gap-3 pt-1">
            <Toggle value={Boolean(form.packaging_required)} onChange={(v) => set('packaging_required', v)} label="Packaging Required" />
            <Toggle value={Boolean(form.accessories_required)} onChange={(v) => set('accessories_required', v)} label="Accessories Required" />
            <Toggle value={Boolean(form.refund_allowed)} onChange={(v) => set('refund_allowed', v)} label="Refund Allowed" />
            <Toggle value={Boolean(form.replacement_allowed)} onChange={(v) => set('replacement_allowed', v)} label="Replacement Allowed" />
            <Toggle value={Boolean(form.exchange_allowed)} onChange={(v) => set('exchange_allowed', v)} label="Exchange Allowed" />
            <Toggle value={Boolean(form.high_risk_requires_manual_review)} onChange={(v) => set('high_risk_requires_manual_review', v)} label="High-Risk Manual Review" />
            <Toggle value={Boolean(form.active)} onChange={(v) => set('active', v)} label="Active" />
          </div>
            </>
          )}
        </form>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-100 flex justify-end gap-2">
          {showPreview ? (
            <>
              <button
                type="button"
                onClick={() => { setShowPreview(false); setRuleMode('customize'); }}
                className="text-sm px-4 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 transition cursor-pointer"
              >
                Back to Customize
              </button>
              <button
                type="button"
                onClick={handleSubmit}
                disabled={saving}
                className="text-sm px-5 py-2 rounded-xl font-semibold flex items-center gap-2 transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 text-white bg-emerald-600 hover:bg-emerald-700"
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
                {isNew ? 'Confirm & Add Policy' : 'Confirm & Save Changes'}
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onClose} className="text-sm px-4 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 transition cursor-pointer">
                Cancel
              </button>
              <button
                type="button"
                onClick={handlePreview}
                className="text-sm px-5 py-2 rounded-xl font-semibold flex items-center gap-2 transition cursor-pointer text-white bg-indigo-600 hover:bg-indigo-700"
              >
                <ArrowRight size={14} />
                Preview &amp; Confirm
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

// ── Rule Card ─────────────────────────────────────────────────────────────────
const RuleCard = ({ rule, onEdit, onToggleActive }) => {
  const isVendor = rule.rule_type === 'VENDOR';
  return (
    <div className={`bg-white/90 backdrop-blur-md rounded-2xl border shadow-xs hover:shadow-md flex flex-col overflow-hidden transition ${rule.active ? 'border-slate-200/80' : 'border-slate-200/70 opacity-70'}`}>
      <div className={`px-4 py-3 flex items-start justify-between gap-2 ${
        isVendor ? 'bg-gradient-to-r from-amber-50/90 to-white/80' : 'bg-gradient-to-r from-blue-50/90 to-white/80'
      }`}>
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full flex items-center gap-1 ${
              isVendor ? 'bg-amber-100 text-amber-700' : 'bg-blue-100 text-blue-700'
            }`}>
              {isVendor ? <Building2 size={9} /> : <Globe size={9} />}
              {isVendor ? 'VENDOR' : 'COMMON'}
            </span>
            <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${catColor(rule.category)}`}>
              {rule.category}
            </span>
            <span className="text-[10px] text-slate-400 font-mono">{rule.policy_rule_id}</span>
          </div>
          <p className="text-sm font-semibold text-slate-900 mt-1 leading-tight truncate">{rule.policy_name}</p>
          {isVendor && rule.vendor_name && (
            <p className="text-[11px] text-amber-700 font-medium mt-0.5 flex items-center gap-1">
              <Building2 size={9} /> {rule.vendor_name} ({rule.vendor_id})
            </p>
          )}
        </div>
        <button onClick={() => onToggleActive(rule)} className="shrink-0 cursor-pointer" title={rule.active ? 'Deactivate' : 'Activate'}>
          {rule.active
            ? <ToggleRight size={22} className={isVendor ? 'text-amber-500' : 'text-indigo-600'} />
            : <ToggleLeft size={22} className="text-slate-400" />}
        </button>
      </div>

    <div className="px-4 py-3 flex flex-col gap-3 flex-1">
      <div className="flex items-center gap-4 text-xs text-slate-600">
        <span className="flex items-center gap-1"><Clock size={11} /> {rule.return_window_days}d window</span>
        <span className="flex items-center gap-1"><Calendar size={11} /> {rule.effective_from?.slice(0, 10) || '—'}</span>
      </div>
      {rule.seal_requirement && (
        <p className="text-[11px] text-slate-500">
          Seal: <span className="font-semibold text-slate-700">{rule.seal_requirement}</span>
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        {(rule.allowed_conditions || []).slice(0, 4).map((c) => (
          <span key={c} className="text-[10px] px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 font-medium border border-blue-100">{c}</span>
        ))}
        {(rule.allowed_conditions || []).length > 4 && (
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 font-medium">+{rule.allowed_conditions.length - 4} more</span>
        )}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-500">
        {rule.refund_allowed && <span className="text-green-600">✓ Refund</span>}
        {rule.replacement_allowed && <span className="text-green-600">✓ Replace</span>}
        {rule.exchange_allowed && <span className="text-green-600">✓ Exchange</span>}
        {rule.packaging_required && <span className="text-amber-600">Pkg req.</span>}
        {rule.accessories_required && <span className="text-amber-600">Accessories req.</span>}
        {rule.high_risk_requires_manual_review && <span className="text-orange-600">Manual Review</span>}
      </div>
    </div>

    <div className="px-4 py-3 border-t border-slate-100 flex items-center justify-between">
      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${rule.active ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'}`}>
        {rule.active ? 'Active' : 'Inactive'}
      </span>
      <button onClick={() => onEdit(rule)} className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition cursor-pointer flex items-center gap-1 text-xs font-medium" title="Edit">
        <Edit2 size={13} />
        <span>Edit</span>
      </button>
    </div>
  </div>
  );
};

// ── Rules Tab ─────────────────────────────────────────────────────────────────
const RulesTab = ({ ruleType, allRules, vendors, onReload }) => {
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [vendorFilter, setVendorFilter] = useState('All');
  const [modalRule, setModalRule] = useState(null);
  const [isNewModal, setIsNewModal] = useState(false);
  const [toastMsg, setToastMsg] = useState('');

  const toast = (msg) => { setToastMsg(msg); setTimeout(() => setToastMsg(''), 3000); };

  const isVendorTab = ruleType === 'VENDOR';
  const rules = allRules.filter((r) => (isVendorTab ? r.rule_type === 'VENDOR' : (r.rule_type === 'COMMON' || !r.rule_type)));

  const categories: string[] = ['All', ...Array.from(new Set<string>(rules.map((r: any) => String(r.category || '')).filter(Boolean)))];
  const vendorIds: string[] = isVendorTab ? ['All', ...Array.from(new Set<string>(rules.map((r: any) => String(r.vendor_id || '')).filter(Boolean)))] : [];

  const filtered = rules.filter((r) => {
    const matchSearch = !search ||
      r.policy_name?.toLowerCase().includes(search.toLowerCase()) ||
      r.policy_rule_id?.toLowerCase().includes(search.toLowerCase()) ||
      r.category?.toLowerCase().includes(search.toLowerCase()) ||
      r.vendor_name?.toLowerCase().includes(search.toLowerCase());
    const matchCat = categoryFilter === 'All' || r.category === categoryFilter;
    const matchVendor = !isVendorTab || vendorFilter === 'All' || r.vendor_id === vendorFilter;
    return matchSearch && matchCat && matchVendor;
  });

  const handleSave = async (form) => {
    if (isNewModal) {
      await createPolicyRule(form);
      toast('Policy rule created.');
    } else {
      const id = modalRule.policy_rule_id || modalRule._id;
      await updatePolicyRule(id, form);
      toast('Policy rule updated.');
    }
    setModalRule(null);
    onReload();
  };

  const handleToggleActive = async (rule) => {
    const id = rule.policy_rule_id || rule._id;
    try {
      await updatePolicyRule(id, { ...rule, active: !rule.active });
      toast(`Rule ${rule.active ? 'deactivated' : 'activated'}.`);
      onReload();
    } catch (err) { toast('Update failed: ' + err.message); }
  };

  return (
    <div className="flex flex-col gap-5">
      {toastMsg && (
        <div className="fixed top-5 right-5 z-50 bg-slate-900 text-white text-xs font-medium px-4 py-2.5 rounded-xl shadow-xl animate-fade-in-up flex items-center gap-2">
          <CheckCircle size={13} className="text-green-400" />{toastMsg}
        </div>
      )}

      {/* Info banner */}
      <div className={`flex items-start gap-3 rounded-2xl px-4 py-3 border text-xs backdrop-blur-sm ${
        isVendorTab
          ? 'bg-amber-50/80 border-amber-200/80 text-amber-800'
          : 'bg-blue-50/80 border-blue-200/80 text-blue-800'
      }`}>
        <Info size={14} className="mt-0.5 shrink-0" />
        <div>
          {isVendorTab
            ? <><strong>Vendor Rules</strong> override common rules for a specific vendor + category. If a vendor has no rule configured, the common rule is used as fallback.</>
            : <><strong>Common Rules</strong> are platform-wide defaults (one per category), used whenever no vendor-specific rule exists.</>
          }
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="relative flex-1 min-w-56">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isVendorTab ? 'Search rules, vendors, categories…' : 'Search rules, IDs, categories…'}
            className="w-full pl-9 pr-4 py-2 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900 placeholder:text-slate-400 shadow-sm"
          />
        </div>

        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="text-sm bg-white border border-slate-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-700 shadow-sm cursor-pointer"
        >
          {categories.map((c) => <option key={c}>{c}</option>)}
        </select>

        {isVendorTab && (
          <select
            value={vendorFilter}
            onChange={(e) => setVendorFilter(e.target.value)}
            className="text-sm bg-white border border-slate-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-amber-400 text-slate-700 shadow-sm cursor-pointer"
          >
            {vendorIds.map((v) => (
              <option key={v} value={v}>
                {v === 'All' ? 'All Vendors' : `${vendors.find((x) => x.vendor_id === v)?.vendor_name || v} (${v})`}
              </option>
            ))}
          </select>
        )}

        <button onClick={onReload} className="p-2 bg-white border border-slate-200 rounded-xl text-slate-500 hover:text-indigo-600 hover:border-indigo-300 transition shadow-sm cursor-pointer" title="Refresh">
          <RefreshCw size={15} />
        </button>

        <button
          onClick={() => { setModalRule(emptyRule(ruleType)); setIsNewModal(true); }}
          className={`flex items-center gap-2 text-white text-sm font-semibold px-4 py-2 rounded-xl shadow-xs transition cursor-pointer ${
            isVendorTab ? 'bg-amber-500 hover:bg-amber-600' : 'bg-blue-600 hover:bg-blue-700'
          }`}
        >
          <Plus size={15} />
          New {isVendorTab ? 'Vendor' : 'Common'} Rule
        </button>
      </div>

      {/* Count badge */}
      <div className="flex items-center gap-2 text-xs text-slate-500">
        <span className={`px-2.5 py-0.5 rounded-full font-semibold ${
          isVendorTab ? 'bg-amber-100 text-amber-700' : 'bg-indigo-100 text-indigo-700'
        }`}>{filtered.length}</span>
        rule{filtered.length !== 1 ? 's' : ''} shown
        {(search || categoryFilter !== 'All' || vendorFilter !== 'All') && (
          <button onClick={() => { setSearch(''); setCategoryFilter('All'); setVendorFilter('All'); }} className="text-slate-400 hover:text-slate-700 underline cursor-pointer">
            clear filters
          </button>
        )}
      </div>

      {/* Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
        {filtered.length === 0 ? (
          <div className="col-span-full flex flex-col items-center py-20 text-slate-400 gap-3">
            {isVendorTab ? <Building2 size={36} className="opacity-30" /> : <Globe size={36} className="opacity-30" />}
            <p className="text-sm">No {isVendorTab ? 'vendor' : 'common'} rules found</p>
            <button
              onClick={() => { setModalRule(emptyRule(ruleType)); setIsNewModal(true); }}
              className={`text-xs font-semibold px-4 py-2 rounded-xl text-white transition cursor-pointer ${
                isVendorTab ? 'bg-amber-500 hover:bg-amber-600' : 'bg-indigo-600 hover:bg-indigo-700'
              }`}
            >
              <Plus size={12} className="inline mr-1" />Create First Rule
            </button>
          </div>
        ) : filtered.map((rule) => (
          <RuleCard
            key={rule.policy_rule_id || rule._id}
            rule={rule}
            onEdit={(r) => { setModalRule({ ...r }); setIsNewModal(false); }}
            onToggleActive={handleToggleActive}
          />
        ))}
      </div>

      {modalRule !== null && (
        <RuleModal
          rule={modalRule}
          onSave={handleSave}
          onClose={() => setModalRule(null)}
          isNew={isNewModal}
          vendors={vendors}
          existingRules={rules}
        />
      )}
    </div>
  );
};

// ── Escalations Tab ───────────────────────────────────────────────────────────
const EscalationsTab = ({ escalations, onReload, onViewConversation }) => {
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [editingEsc, setEditingEsc] = useState(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [statusDraft, setStatusDraft] = useState('OPEN');
  const [saving, setSaving] = useState(false);
  const [toastMsg, setToastMsg] = useState('');

  const toast = (msg) => { setToastMsg(msg); setTimeout(() => setToastMsg(''), 3000); };

  const filtered = escalations.filter((e) => {
    const matchStatus = statusFilter === 'ALL' || e.status === statusFilter;
    const q = search.toLowerCase();
    const matchSearch = !q ||
      e.escalation_id?.toLowerCase().includes(q) ||
      e.full_name?.toLowerCase().includes(q) ||
      e.email?.toLowerCase().includes(q) ||
      e.reason?.toLowerCase().includes(q) ||
      e.case_id?.toLowerCase().includes(q);
    return matchStatus && matchSearch;
  });

  const handleSaveUpdate = async (e) => {
    e.preventDefault();
    if (!editingEsc) return;
    setSaving(true);
    try {
      await updateEscalation(editingEsc.escalation_id, { status: statusDraft, notes: notesDraft });
      toast(`Escalation ${editingEsc.escalation_id} updated.`);
      setEditingEsc(null);
      onReload();
    } catch (err) {
      toast('Update failed: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {toastMsg && (
        <div className="fixed top-5 right-5 z-50 bg-slate-900 text-white text-xs font-medium px-4 py-2.5 rounded-xl shadow-xl animate-fade-in-up flex items-center gap-2">
          <CheckCircle size={13} className="text-green-400" />{toastMsg}
        </div>
      )}

      <div className="flex items-center gap-3 flex-wrap">
        <div className="relative flex-1 min-w-56">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search escalations, customer, reason, case ID…"
            className="w-full pl-9 pr-4 py-2 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-900 placeholder:text-slate-400 shadow-sm"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm bg-white border border-slate-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-slate-700 shadow-sm cursor-pointer"
        >
          <option value="ALL">All Statuses</option>
          {ESCALATION_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <button onClick={onReload} className="p-2 bg-white border border-slate-200 rounded-xl text-slate-500 hover:text-indigo-600 hover:border-indigo-300 transition shadow-sm cursor-pointer" title="Refresh">
          <RefreshCw size={15} />
        </button>
      </div>

      <div className="flex flex-col gap-3">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center py-20 text-slate-400 gap-2 bg-white/80 rounded-2xl border border-slate-200">
            <AlertTriangle size={32} className="opacity-30" />
            <p className="text-sm">No escalations found</p>
          </div>
        ) : filtered.map((esc) => (
          <div key={esc.escalation_id} className="bg-white/90 backdrop-blur-md rounded-2xl border border-slate-200/80 p-5 shadow-xs flex flex-col gap-3">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-xs font-bold text-slate-900">{esc.escalation_id}</span>
                  <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full border ${escalationStatusStyle(esc.status)}`}>
                    {esc.status}
                  </span>
                  {esc.case_id && (
                    <span className="text-[11px] font-mono bg-blue-50 text-blue-700 border border-blue-200 px-2 py-0.5 rounded-md">
                      {esc.case_id}
                    </span>
                  )}
                  {esc.notify_status && (
                    <span className="text-[10px] text-slate-500 flex items-center gap-1">
                      <Mail size={10} /> {esc.notify_status}
                    </span>
                  )}
                </div>
                <p className="text-sm font-semibold text-slate-900 mt-1.5">{esc.reason}</p>
              </div>
              <div className="flex items-center gap-2">
                {esc.customer_id && esc.session_id && (
                  <button
                    onClick={() => onViewConversation(esc.customer_id, esc.session_id)}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 transition cursor-pointer flex items-center gap-1.5"
                  >
                    <MessageSquare size={12} /> View Chat
                  </button>
                )}
                <button
                  onClick={() => {
                    setEditingEsc(esc);
                    setStatusDraft(esc.status || 'OPEN');
                    setNotesDraft(esc.notes || '');
                  }}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white transition cursor-pointer flex items-center gap-1.5"
                >
                  <Edit2 size={12} /> Update
                </button>
              </div>
            </div>

            {esc.summary && (
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-100 rounded-xl p-3 leading-relaxed">
                {esc.summary}
              </p>
            )}

            {esc.case_brief && (
              <div className="rounded-xl border border-blue-200/80 bg-blue-50/50 p-3 flex flex-col gap-2">
                <div className="text-[11px] font-bold uppercase tracking-wider text-blue-700">
                  Zero-Touch Case Brief
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                  {esc.case_brief.order_details && (
                    <div className="bg-white rounded-lg border border-blue-100 p-2">
                      <div className="text-[10px] font-semibold uppercase text-slate-400">Order Details</div>
                      <div className="font-semibold text-slate-800 truncate">{esc.case_brief.order_details.product_name}</div>
                      <div className="text-[11px] text-slate-500">
                        {esc.case_brief.order_details.order_id} · {esc.case_brief.order_details.currency} {esc.case_brief.order_details.total_amount}
                      </div>
                    </div>
                  )}
                  {esc.case_brief.fraud_assessment && (
                    <div className="bg-white rounded-lg border border-blue-100 p-2">
                      <div className="text-[10px] font-semibold uppercase text-slate-400">Fraud Score</div>
                      <div className={`font-bold ${esc.case_brief.fraud_assessment.risk_score >= 70 ? 'text-rose-600' : 'text-emerald-600'}`}>
                        {esc.case_brief.fraud_assessment.risk_score}/100 ({esc.case_brief.fraud_assessment.risk_level})
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Return rate: {esc.case_brief.fraud_assessment.return_rate_percent}%
                      </div>
                    </div>
                  )}
                  {esc.case_brief.evidence_verdict && (
                    <div className="bg-white rounded-lg border border-blue-100 p-2">
                      <div className="text-[10px] font-semibold uppercase text-slate-400">Evidence Verdict</div>
                      <div className="font-semibold text-slate-800">{esc.case_brief.evidence_verdict.verdict}</div>
                      <div className="text-[11px] text-slate-500 line-clamp-2">{esc.case_brief.evidence_verdict.summary}</div>
                    </div>
                  )}
                </div>
                {esc.case_brief.recommended_action && (
                  <div className="text-xs text-blue-900 bg-white border border-blue-100 rounded-lg px-2.5 py-1.5">
                    <span className="font-semibold">Recommended Action: </span>
                    {esc.case_brief.recommended_action}
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between flex-wrap gap-2 text-[11px] text-slate-500">
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1 font-medium text-slate-700">
                  <User size={11} /> {esc.full_name || esc.customer_id}
                </span>
                {esc.email && <span>{esc.email}</span>}
              </div>
              <div className="flex items-center gap-3">
                {esc.notified_at && <span>Notified: {new Date(esc.notified_at).toLocaleString()}</span>}
                {esc.resolved_at && <span className="text-emerald-600 font-medium">Resolved: {new Date(esc.resolved_at).toLocaleString()}</span>}
              </div>
            </div>

            {esc.notes && (
              <div className="text-xs text-slate-700 bg-amber-50/70 border border-amber-200/70 rounded-xl px-3 py-2">
                <span className="font-semibold text-amber-800">Admin Notes: </span>{esc.notes}
              </div>
            )}
          </div>
        ))}
      </div>

      {editingEsc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
          <form onSubmit={handleSaveUpdate} className="bg-white rounded-3xl shadow-2xl w-full max-w-md p-6 flex flex-col gap-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="font-semibold text-slate-900 text-sm">Update Escalation {editingEsc.escalation_id}</h3>
              <button type="button" onClick={() => setEditingEsc(null)} className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer">
                <X size={16} />
              </button>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Status</label>
              <select
                value={statusDraft}
                onChange={(e) => setStatusDraft(e.target.value)}
                className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-900"
              >
                {ESCALATION_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Resolution Notes</label>
              <textarea
                rows={4}
                maxLength={2000}
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                placeholder="Add internal notes or resolution details…"
                className="text-sm border border-slate-200 rounded-xl px-3 py-2 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-900 resize-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditingEsc(null)} className="text-sm px-4 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer">
                Cancel
              </button>
              <button type="submit" disabled={saving} className="text-sm px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                Save
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

// ── Conversations Tab ─────────────────────────────────────────────────────────
const ConversationsTab = ({ conversations, initialTarget, onReload }) => {
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(initialTarget || null);
  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const openDetail = useCallback(async (customerId, sessionId) => {
    setSelected({ customer_id: customerId, session_id: sessionId });
    setLoadingDetail(true);
    try {
      const res = await fetchAdminConversationDetail(customerId, sessionId);
      setDetail(res);
    } catch {
      setDetail({ messages: [], pending: null, error: 'Failed to load transcript.' });
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (initialTarget?.customer_id && initialTarget?.session_id) {
      openDetail(initialTarget.customer_id, initialTarget.session_id);
    }
  }, [initialTarget, openDetail]);

  const filtered = conversations.filter((c) => {
    const q = search.toLowerCase();
    return !q ||
      c.full_name?.toLowerCase().includes(q) ||
      c.customer_id?.toLowerCase().includes(q) ||
      c.title?.toLowerCase().includes(q);
  });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 h-full min-h-[500px]">
      {/* Left list */}
      <div className="lg:col-span-5 bg-white/90 backdrop-blur-md rounded-2xl border border-slate-200/80 flex flex-col overflow-hidden shadow-xs">
        <div className="p-3 border-b border-slate-100 flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer or title…"
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-900"
            />
          </div>
          <button onClick={onReload} className="p-1.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-500 hover:text-blue-600 cursor-pointer" title="Refresh">
            <RefreshCw size={13} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {filtered.length === 0 ? (
            <p className="text-xs text-slate-400 text-center py-12">No conversations found.</p>
          ) : filtered.map((c) => {
            const isActive = selected?.session_id === c.session_id && selected?.customer_id === c.customer_id;
            return (
              <button
                key={`${c.customer_id}:${c.session_id}`}
                onClick={() => openDetail(c.customer_id, c.session_id)}
                className={`w-full text-left px-4 py-3 hover:bg-slate-50 transition cursor-pointer ${isActive ? 'bg-blue-50/70' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900 truncate">{c.full_name || c.customer_id}</span>
                  <span className="text-[10px] text-slate-400 shrink-0">
                    {c.updated_at ? new Date(c.updated_at).toLocaleDateString() : ''}
                  </span>
                </div>
                <p className="text-xs text-slate-600 truncate mt-0.5">{c.title || 'Untitled session'}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Right transcript */}
      <div className="lg:col-span-7 bg-white/90 backdrop-blur-md rounded-2xl border border-slate-200/80 flex flex-col overflow-hidden shadow-xs">
        {!selected ? (
          <div className="flex-1 flex flex-col items-center justify-center text-slate-400 gap-2 p-8">
            <MessageSquare size={32} className="opacity-30" />
            <p className="text-sm">Select a conversation to view transcript</p>
          </div>
        ) : loadingDetail ? (
          <div className="flex-1 flex items-center justify-center text-slate-400">
            <Loader2 size={24} className="animate-spin" />
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-3">
            <div className="border-b border-slate-100 pb-3 flex items-center justify-between">
              <div>
                <p className="text-xs font-bold text-slate-900">Session Transcript</p>
                <p className="text-[11px] text-slate-400 font-mono">{selected.customer_id} · {selected.session_id}</p>
              </div>
              {detail?.pending && (
                <span className="text-[10px] font-semibold px-2.5 py-1 rounded-full bg-amber-100 text-amber-700 border border-amber-200">
                  Pending Confirmation: {detail.pending.order_id}
                </span>
              )}
            </div>
            {(detail?.messages || []).length === 0 ? (
              <p className="text-xs text-slate-400 text-center py-8">No messages in this checkpoint.</p>
            ) : (
              detail.messages.map((m, idx) => (
                <div
                  key={idx}
                  className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                    m.role === 'user'
                      ? 'ml-auto bg-blue-600 text-white rounded-tr-xs'
                      : 'bg-slate-100 text-slate-800 rounded-tl-xs'
                  }`}
                >
                  {m.content}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};

// ── Main Dashboard ────────────────────────────────────────────────────────────
export const AdminDashboard = ({ adminUsername, onLogout }) => {
  const [activeSection, setActiveSection] = useState('common-rules');
  const [allRules, setAllRules] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [escalations, setEscalations] = useState([]);
  const [conversations, setConversations] = useState([]);
  const [targetConversation, setTargetConversation] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [rulesRes, vendorsRes, escRes, convRes] = await Promise.all([
        fetchPolicyRules(),
        fetchVendorsForRules().catch(() => ({ vendors: [] })),
        fetchEscalations().catch(() => []),
        fetchAdminConversations().catch(() => []),
      ]);
      setAllRules(rulesRes.rules || []);
      setVendors(vendorsRes.vendors || []);
      setEscalations(Array.isArray(escRes) ? escRes : []);
      setConversations(Array.isArray(convRes) ? convRes : []);
    } catch (err) {
      setError(err.message || 'Failed to load data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);

  const commonRules = allRules.filter((r) => r.rule_type === 'COMMON' || !r.rule_type);
  const vendorRules = allRules.filter((r) => r.rule_type === 'VENDOR');
  const openEscalationsCount = escalations.filter((e) => e.status !== 'RESOLVED').length;

  const stats = {
    totalCommon: commonRules.length,
    activeCommon: commonRules.filter((r) => r.active).length,
    totalVendor: vendorRules.length,
    activeVendor: vendorRules.filter((r) => r.active).length,
    openEscalations: openEscalationsCount,
    totalConversations: conversations.length,
  };

  const navItems = [
    { id: 'common-rules', label: 'Common Rules', icon: Globe, badge: commonRules.length },
    { id: 'vendor-rules', label: 'Vendor Rules', icon: Building2, badge: vendorRules.length },
    { id: 'escalations', label: 'Escalations', icon: AlertTriangle, badge: openEscalationsCount },
    { id: 'conversations', label: 'Conversations', icon: MessageSquare, badge: conversations.length },
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  ];

  return (
    <div className="h-screen w-screen bg-sns-mesh flex overflow-hidden">
      {/* Sidebar */}
      <aside className="w-64 bg-white/85 backdrop-blur-md border-r border-slate-200/80 text-slate-800 flex flex-col shrink-0 h-full overflow-y-auto shadow-xs">
        <div className="px-5 py-4 border-b border-slate-200/80 flex items-center gap-3">
          <div className="relative shrink-0 flex items-center justify-center py-0.5">
            <img src={logo} alt="SNS Square" className="h-8 w-auto object-contain select-none" draggable={false} />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-900 tracking-tight leading-tight">Admin Portal</p>
            <p className="text-[11px] text-slate-500 leading-tight">Business Config</p>
          </div>
        </div>

        <nav className="flex-1 px-3 py-4 flex flex-col gap-1.5">
          {navItems.map(({ id, label, icon: Icon, badge }) => {
            const active = activeSection === id;
            return (
              <button
                key={id}
                onClick={() => setActiveSection(id)}
                className={`flex items-center gap-2.5 w-full text-left px-3.5 py-2.5 rounded-xl text-sm transition cursor-pointer ${
                  active
                    ? 'bg-blue-600 text-white font-semibold shadow-xs'
                    : 'text-slate-600 hover:bg-blue-50/70 hover:text-blue-700 font-medium'
                }`}
              >
                <Icon size={15} />
                <span>{label}</span>
                {badge > 0 && (
                  <span className={`ml-auto text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    active ? 'bg-white/20 text-white' : 'bg-blue-100 text-blue-700'
                  }`}>
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
          {/* Fallback resolution info */}
          <div className="mt-4 px-3.5 py-3 bg-blue-50/70 border border-blue-200/70 rounded-2xl text-[11px] text-slate-600 leading-relaxed">
            <p className="text-slate-800 font-semibold mb-1.5 flex items-center gap-1.5">
              <ArrowRight size={11} className="text-blue-600" /> Resolution Order
            </p>
            <p className="flex items-center gap-1.5 font-medium text-amber-700"><Building2 size={10} /> Vendor Rule</p>
            <p className="text-slate-400 text-[10px] ml-4">↓ if not found</p>
            <p className="flex items-center gap-1.5 font-medium text-blue-700"><Globe size={10} /> Common Rule</p>
          </div>
        </nav>

        <div className="px-4 py-4 border-t border-slate-200/80 bg-white/60">
          <div className="flex items-center gap-2.5 mb-3">
            <div className="w-8 h-8 rounded-full bg-blue-600 flex items-center justify-center text-xs font-bold text-white shrink-0 shadow-xs">
              {(adminUsername || 'A')[0].toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-slate-900 truncate">{adminUsername || 'Admin'}</p>
              <p className="text-[10px] text-slate-500">Administrator</p>
            </div>
          </div>
          <button onClick={onLogout} className="flex items-center gap-2 w-full text-xs font-medium text-slate-500 hover:text-rose-600 hover:bg-rose-50/80 rounded-xl py-2 px-2.5 transition cursor-pointer">
            <LogOut size={13} />Sign Out
          </button>
        </div>
      </aside>

      {/* Main */}
      <main className="flex-1 flex flex-col h-full overflow-hidden">
        <header className="bg-white/90 backdrop-blur-md border-b border-slate-200/80 shadow-xs px-8 py-3.5 flex items-center justify-between shrink-0">
          <div>
            <h1 className="text-base font-bold text-slate-900 tracking-tight">
              {activeSection === 'common-rules' && 'Common Policy Rules'}
              {activeSection === 'vendor-rules' && 'Vendor Policy Rules'}
              {activeSection === 'escalations' && 'Support Escalations'}
              {activeSection === 'conversations' && 'Customer Conversations'}
              {activeSection === 'overview' && 'Overview'}
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              {activeSection === 'common-rules' && 'Platform-wide fallback rules · Applied when no vendor rule exists for a category'}
              {activeSection === 'vendor-rules' && 'Vendor-specific overrides · Take priority over common rules per vendor + category'}
              {activeSection === 'escalations' && 'Review and resolve escalated customer support requests'}
              {activeSection === 'conversations' && 'Inspect customer chat transcripts and pending confirmations'}
              {activeSection === 'overview' && 'Business configuration and support summary'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1.5 bg-blue-50/80 border border-blue-200/80 text-blue-700 text-xs font-semibold px-3 py-1.5 rounded-xl shadow-2xs">
              <ShieldCheck size={13} />Admin Session
            </span>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-8 py-6">
          {loading && (
            <div className="flex items-center justify-center py-20 text-slate-400">
              <Loader2 size={28} className="animate-spin" />
            </div>
          )}
          {error && !loading && (
            <div className="flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl px-4 py-3 mb-4">
              <AlertCircle size={13} />{error}
            </div>
          )}

          {!loading && activeSection === 'overview' && (
            <div className="flex flex-col gap-6">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
                <StatCard icon={Globe} label="Common Rules" value={`${stats.activeCommon} / ${stats.totalCommon}`} color="bg-indigo-50 border-indigo-200 text-indigo-700" />
                <StatCard icon={Building2} label="Vendor Rules" value={`${stats.activeVendor} / ${stats.totalVendor}`} color="bg-amber-50 border-amber-200 text-amber-700" />
                <StatCard icon={AlertTriangle} label="Open Escalations" value={stats.openEscalations} color="bg-rose-50 border-rose-200 text-rose-700" />
                <StatCard icon={MessageSquare} label="Chat Sessions" value={stats.totalConversations} color="bg-blue-50 border-blue-200 text-blue-700" />
              </div>

              <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
                <h2 className="text-sm font-semibold text-slate-800 mb-4">Rule Resolution per Category</h2>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-slate-100">
                        <th className="text-left pb-2 text-slate-500 font-medium pr-4">Category</th>
                        <th className="text-center pb-2 text-indigo-600 font-medium px-4">Common Rule</th>
                        <th className="text-center pb-2 text-amber-600 font-medium px-4">Vendor Overrides</th>
                        <th className="text-left pb-2 text-slate-500 font-medium pl-4">Allowed Conditions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...new Set(allRules.map((r) => r.category).filter(Boolean))].sort().map((cat) => {
                        const common = commonRules.find((r) => r.category === cat);
                        const vCount = vendorRules.filter((r) => r.category === cat).length;
                        return (
                          <tr key={cat} className="border-b border-slate-50 hover:bg-slate-50 transition">
                            <td className="py-2.5 pr-4">
                              <span className={`px-2 py-0.5 rounded-full font-medium ${catColor(cat)}`}>{cat}</span>
                            </td>
                            <td className="py-2.5 px-4 text-center">
                              {common ? (
                                <span className="text-green-600 font-semibold inline-flex items-center gap-1">
                                  <CheckCircle size={12} /> {common.return_window_days}d
                                </span>
                              ) : (
                                <span className="text-slate-300">—</span>
                              )}
                            </td>
                            <td className="py-2.5 px-4 text-center">
                              {vCount > 0 ? (
                                <span className="bg-amber-100 text-amber-700 font-semibold px-2 py-0.5 rounded-full">{vCount}</span>
                              ) : (
                                <span className="text-slate-300">—</span>
                              )}
                            </td>
                            <td className="py-2.5 pl-4 text-slate-600">
                              {(common?.allowed_conditions || []).join(', ') || '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {!loading && activeSection === 'common-rules' && (
            <RulesTab ruleType="COMMON" allRules={allRules} vendors={vendors} onReload={loadAll} />
          )}

          {!loading && activeSection === 'vendor-rules' && (
            <RulesTab ruleType="VENDOR" allRules={allRules} vendors={vendors} onReload={loadAll} />
          )}

          {!loading && activeSection === 'escalations' && (
            <EscalationsTab
              escalations={escalations}
              onReload={loadAll}
              onViewConversation={(customerId, sessionId) => {
                setTargetConversation({ customer_id: customerId, session_id: sessionId });
                setActiveSection('conversations');
              }}
            />
          )}

          {!loading && activeSection === 'conversations' && (
            <ConversationsTab
              conversations={conversations}
              initialTarget={targetConversation}
              onReload={loadAll}
            />
          )}
        </div>
      </main>
    </div>
  );
};
