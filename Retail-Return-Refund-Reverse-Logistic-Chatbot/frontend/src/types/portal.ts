export type PortalRole = 'delivery_agent' | 'warehouse' | 'qc' | 'accountant' | 'seller';

export interface PortalUser {
  email: string;
  name: string;
  role: PortalRole;
  vendorId?: string | null;
}

export interface AuthSession {
  token: string;
  user: PortalUser;
}

export type BadgeTone = 'pending' | 'progress' | 'done' | 'failed';

export type DeliveryTaskType = 'pickup' | 'replacement';
export type DeliveryTaskStatus = 'Pending' | 'In Progress' | 'Completed';

export interface DeliveryTask {
  id: string;
  returnId: string;
  orderId: string;
  productName: string;
  productSku: string;
  productImage?: string | null;
  quantity: number;
  type: DeliveryTaskType;
  customerName: string;
  phone: string;
  address: string;
  status: DeliveryTaskStatus;
  completedAt?: string;
  routeStop?: number | null;
  routeZone?: string;
  pincode?: string;
  priority?: 'SLA_BREACH' | 'HIGH_VALUE' | 'URGENT' | 'STANDARD';
  hoursOpen?: number;
  orderAmount?: number;
}

export type WarehouseReturnStatus = 'Awaiting Drop' | 'Received';

export interface WarehouseReturnItem {
  id: string;
  returnId: string;
  orderId: string;
  productName: string;
  productSku: string;
  productImage?: string | null;
  quantity: number;
  deliveryAgentName: string;
  status: WarehouseReturnStatus;
  serviceNowTicketId?: string;
  receivedAt?: string;
  createdAt?: string;
  dispositionRoute?: 'FAST_TRACK_RESTOCK' | 'STANDARD_QC' | 'HIGH_RISK_INSPECTION';
  hoursInTransit?: number;
  delayAlert?: boolean;
}

export type QCRequestType = 'Refund' | 'Replacement';
export type QCItemStatus = 'Pending' | 'Completed';
export type QCOutcome = 'Approved' | 'Rejected';

export interface QCChecklistItem {
  key: string;
  label: string;
  passed: boolean;
}

export interface QCItem {
  id: string;
  returnId: string;
  orderId: string;
  productName: string;
  productSku: string;
  reason: string;
  requestType: QCRequestType;
  status: QCItemStatus;
  customerImages: string[];
  imageValidationResult?: string;
  catalogImageUrl?: string | null;
  pickupPhotoUrl?: string | null;
  aiSuggestion?: {
    checklist: QCChecklistItem[];
    suggestedOutcome: QCOutcome;
    confidence: number;
    warnings: string[];
    suggestedRejectionRemarks: string;
  };
  checklist?: QCChecklistItem[];
  outcome?: QCOutcome;
  remarks?: string;
  submittedAt?: string;
}

export type RefundStatus = 'Pending Confirmation' | 'Processing' | 'Completed' | 'Failed';

export interface AccountantRefundItem {
  id: string;
  refundId: string;
  returnId: string;
  orderId: string;
  customerName: string;
  customerEmail: string;
  amount: number;
  paymentMethod: string;
  qcResult: QCOutcome;
  status: RefundStatus;
  failureReason?: string;
  updatedAt: string;
  paymentLinkStatus?: string | null;
  paymentId?: string | null;
  paymentLinkId?: string | null;
  refundStatus?: string | null;
  shortUrl?: string | null;
  amountPaid?: number | null;
  guardFlags?: string[];
  guardBlocked?: boolean;
}

export interface OtpVerifyResponse {
  ok: boolean;
  message: string;
  status?: string;
}

export type SellerDispositionAction = 'RESTOCK' | 'RTV_PICKUP' | 'LIQUIDATE';

export interface SellerVendorOption {
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  city?: string | null;
  state?: string | null;
  returnSupported: boolean;
  replacementSupported: boolean;
  warrantySupported: boolean;
  orderCount: number;
  returnCount: number;
}

export interface SellerReturnItem {
  caseId: string;
  orderId: string;
  productId: string;
  productName: string;
  category?: string | null;
  productImage?: string | null;
  vendorId?: string | null;
  vendorName?: string | null;
  customerName?: string | null;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  orderAmount: number;
  returnReason: string;
  returnStatus: string;
  pickupStatus?: string | null;
  replacementRequested?: boolean;
  warehouseStatus?: string | null;
  qcStatus?: string | null;
  qcOutcome?: QCOutcome | null;
  qcRemarks?: string | null;
  customerImages: string[];
  refundStatus?: string | null;
  refundAmount?: number | null;
  refundId?: string | null;
  replacementStatus?: string | null;
  sellerDisposition?: SellerDispositionAction | string | null;
  sellerDispositionNotes?: string | null;
  disputeStatus?: string | null;
  disputeReason?: string | null;
  disputeEscalationId?: string | null;
  replacementDispatched?: boolean;
  replacementTracking?: string | null;
  autoRestockEligible?: boolean;
  aiDisposition?: {
    recommendedAction: SellerDispositionAction;
    netRecoveryUsd: number;
    resalePct: number;
    rationale: string;
    safeForBulkAutoApply: boolean;
  };
  disputeCopilot?: {
    flagged: boolean;
    severity: 'HIGH' | 'MEDIUM' | 'NONE';
    signals: string[];
    suggestedReason: string;
    suggestedNotes: string;
  };
  createdAt: string;
}

export interface SellerDisputeDraftResponse {
  flagged: boolean;
  severity: 'HIGH' | 'MEDIUM' | 'NONE';
  signals: string[];
  suggestedReason: string;
  suggestedNotes: string;
  clipSimilarity: number | null;
}

export interface SellerInsightsAnalysisResponse {
  source: 'llm' | 'heuristic';
  executiveSummary: string;
  skuRecommendations: Array<{
    productId: string;
    productName: string;
    rootCause: string;
    listingFix: string;
    packagingFix: string;
    estimatedMonthlySavingsUsd: number;
  }>;
}

export interface SellerPolicySimulationResponse {
  category: string;
  proposedWindowDays: number;
  totalCategoryOrders: number;
  totalCategoryReturns: number;
  baselinePayoutAtRisk: number;
  blockedReturnsCount: number;
  blockedByWindow: number;
  blockedByPackagingOrSeal: number;
  estimatedSavingsUsd: number;
  customerImpactPct: number;
  advisoryNote: string;
}

export interface SellerReplacementItem {
  caseId: string;
  orderId: string;
  originalProductId?: string | null;
  originalProductName: string;
  replacementProductId?: string | null;
  replacementProductName?: string | null;
  productImage?: string | null;
  vendorId?: string | null;
  vendorName?: string | null;
  customerName?: string | null;
  stockStatus?: string | null;
  stockQuantity: number;
  stockReserved: boolean;
  status: string;
  deliveryAgentName?: string | null;
  dispatched?: boolean;
  trackingNumber?: string | null;
  createdAt: string;
}

export interface SellerSettlementItem {
  id: string;
  refundId: string;
  returnId: string;
  orderId: string;
  productName?: string | null;
  vendorId?: string | null;
  vendorName?: string | null;
  customerName: string;
  amount: number;
  paymentMethod: string;
  qcResult: string;
  status: RefundStatus;
  failureReason?: string | null;
  returnReason?: string | null;
  disputeStatus?: string | null;
  liability: 'SELLER_BORNE' | 'DISPUTED' | 'PLATFORM_ABSORBED';
  updatedAt: string;
}

export interface SellerPolicyRule {
  policyRuleId: string;
  policyName: string;
  ruleType: 'COMMON' | 'VENDOR';
  vendorId?: string | null;
  vendorName?: string | null;
  category: string;
  returnWindowDays: number;
  allowedConditions: string[];
  packagingRequired: boolean;
  sealRequirement?: string | null;
  accessoriesRequired: boolean;
  refundAllowed: boolean;
  replacementAllowed: boolean;
  exchangeAllowed: boolean;
}

export interface SellerPolicyRequest {
  id: string;
  vendorId: string;
  vendorName?: string | null;
  category: string;
  requestedWindowDays: number;
  notes?: string | null;
  status: string;
  createdAt: string;
}

export interface SellerOverviewResponse {
  scopedVendorId: string | null;
  activeVendorFilter: string;
  vendors: SellerVendorOption[];
  kpis: {
    totalOrders: number;
    grossSales: number;
    totalReturns: number;
    returnRatePercent: number;
    actionRequiredCount: number;
    netRefundImpact: number;
    autoRestockCount: number;
    projectedRecoveryUsd?: number;
    flaggedDisputeCount?: number;
  };
  returns: SellerReturnItem[];
  replacements: SellerReplacementItem[];
  settlements: SellerSettlementItem[];
  policies: SellerPolicyRule[];
  policyRequests: SellerPolicyRequest[];
  insights: {
    topSkus: Array<{
      productId: string;
      productName: string;
      category: string;
      returnCount: number;
      topReason: string;
      recommendation: string;
    }>;
    reasonBreakdown: Array<{ reason: string; count: number }>;
    spikeAlert: string | null;
  };
}
