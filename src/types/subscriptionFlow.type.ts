/* eslint-disable @typescript-eslint/no-namespace */

import type { Timestamp } from "firebase-admin/firestore";

// ─── Enums ───

export type PersonaType = "job_seeker" | "recruiter";
export type SubscriptionStatus =
  | "active"
  | "past_due"
  | "cancelled"
  | "incomplete"
  | "paused";
export type BillingInterval = "one_off" | "month" | "year" | "day";
export type PaymentStatus = "paid" | "failed" | "refunded";

// ─── Firestore Document Types ───
// These map directly to Firestore documents.
// IDs are the document ID unless noted otherwise.

/**
 * Collection: `subscription_plans`
 * Document ID: plan slug (e.g. "job_seeker_pro")
 */
export interface SubscriptionPlanDoc {
  name: string;
  slug: string;
  persona: PersonaType;
  stripe_product_id: string | null;
  stripe_price_id: string | null;
  stripe_annual_price_id?: string | null;
  stripe_one_off_price_id?: string | null;
  paystack_plan_code?: string | null;
  paystack_annual_plan_code?: string | null;
  price: {
    priceInDollars: number;
    priceInNaira: number;
    priceInEuros: number;
    priceInOtherAfricanCountries: number;
  };
  annual_price: {
    priceInDollars: number;
    priceInNaira: number;
    priceInEuros: number;
    priceInOtherAfricanCountries: number;
  } | null;
  one_off_price?: {
    priceInDollars: number;
    priceInNaira: number;
    priceInEuros: number;
    priceInOtherAfricanCountries: number;
  } | null;
  features: PlanFeatures;
  sort_order: number;
  is_active: boolean;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/**
 * Collection: `users/{userId}/subscriptions`
 * Document ID: auto-generated
 * Only one document should have status in ['active', 'past_due']
 */
export interface UserSubscriptionDoc {
  user_id: string;
  plan_slug: string; // references subscription_plans doc ID
  provider?: "stripe" | "paystack";
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  paystack_reference?: string | null;
  status: SubscriptionStatus;
  current_period_start: Timestamp | null;
  current_period_end: Timestamp | null;
  cancel_at_period_end: boolean;
  cancelled_at: Timestamp | null;
  metadata: Record<string, unknown>;
  created_at: Timestamp;
  updated_at: Timestamp;
  billing_interval: BillingInterval | null;
}

/**
 * Collection: `users/{userId}/payments`
 * Document ID: stripe_invoice_id or auto-generated
 */
export interface PaymentDoc {
  user_id: string;
  subscription_doc_id: string | null;
  stripe_invoice_id: string | null;
  stripe_payment_intent_id: string | null;
  provider?: "stripe" | "paystack";
  provider_reference?: string | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
  description: string | null;
  paid_at: Timestamp | null;
  created_at: Timestamp;
}

export interface SubscriptionHistoryDoc {
  user_id: string;
  subscription_doc_id: string | null;
  provider: "stripe" | "paystack";
  event_type:
    | "created"
    | "updated"
    | "plan_changed"
    | "cancel_requested"
    | "reactivated"
    | "deleted"
    | "renewed"
    | "payment_recorded";
  plan_slug: string | null;
  status: SubscriptionStatus | null;
  billing_interval: BillingInterval | null;
  provider_reference: string | null;
  metadata: Record<string, unknown>;
  created_at: Timestamp;
}

/**
 * Collection: `users/{userId}/invoices`
 * Document ID: auto-generated
 * Created after each successful payment. PDF is generated on-the-fly.
 */
export interface InvoiceDoc {
  invoice_number: string;
  user_id: string;
  user_email: string;
  user_name: string;
  payment_doc_id: string;
  subscription_doc_id: string | null;
  provider: "stripe" | "paystack";
  provider_reference: string | null;
  plan_slug: string;
  plan_name: string;
  billing_interval: BillingInterval | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
  description: string | null;
  paid_at: Timestamp | null;
  created_at: Timestamp;
}

/**
 * Collection: `users/{userId}/feature_usage`
 * Document ID: `{feature_key}_{period}` (e.g. "mock_interviews_2026-03")
 */
export interface FeatureUsageDoc {
  user_id: string;
  feature_key: keyof PlanFeatures;
  period: string; // "2026-03"
  usage_count: number;
  updated_at: Timestamp;
}

/**
 * Collection: `processed_events`
 * Document ID: Stripe event ID (evt_xxx)
 */
export interface ProcessedEventDoc {
  event_type: string;
  processed_at: Timestamp;
}

export interface WebhookFailureDoc {
  event_id: string;
  event_type: string;
  provider: "stripe" | "paystack";
  reason: string;
  stripe_subscription_id?: string | null;
  stripe_customer_id?: string | null;
  paystack_reference?: string | null;
  metadata: Record<string, unknown>;
  created_at: Timestamp;
}

/**
 * Collection: `PaystackCheckouts`
 * Document ID: the Paystack transaction reference (ps_xxx)
 * Written when a Paystack transaction is initialized, before the user is
 * redirected to Paystack. Lets `charge.success` recover the plan/billing
 * context by reference when Paystack metadata is incomplete.
 */
export interface PaystackCheckoutDoc {
  reference: string;
  user_id: string | null;
  email: string;
  plan_slug: string;
  billing_interval: BillingInterval;
  amount: number; // major units (e.g. naira)
  status: "initialized" | "completed";
  created_at: Timestamp;
}

// ─── Plan Features (marketing-level JSONB shape) ───

export interface PlanFeatures {
  cv_templates?: { allowed: boolean; limit?: number; period?: "month" | "day" };
  job_applications_per_day?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  ats_optimizer?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  auto_apply?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  cv_studio?: { allowed: boolean; limit?: number; period?: "month" | "day" };
  resume_generation?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  mock_interviews?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  talent_search?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  ai_matching?: { allowed: boolean; limit?: number; period?: "month" | "day" };
  candidate_profiles_per_month?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  bulk_outreach?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  ats_integration?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  team_seats?: { allowed: boolean; limit?: number; period?: "month" | "day" };
  job_postings_per_month?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  analytics_dashboard?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  api_access?: { allowed: boolean; limit?: number; period?: "month" | "day" };
  dedicated_support?: {
    allowed: boolean;
    limit?: number;
    period?: "month" | "day";
  };
  [key: string]: unknown;
}

// ─── Entitlement Runtime Types ───

export interface EntitlementMap {
  user_id: string;
  plan_slug: string;
  plan_name: string;
  persona: PersonaType;
  features: PlanFeatures;
}

export interface AccessCheckResult {
  allowed: boolean;
  reason?:
    | "feature_not_available"
    | "plan_upgrade_required"
    | "usage_limit_reached";
  required_plan?: MinimalPlan | null;
  limit?: number | null;
  usage?: number;
  remaining?: number;
  resets_at?: Date;
  plan?: string;
}

export interface MinimalPlan {
  slug: string;
  name: string;
  price: SubscriptionPlanDoc["price"];
}

export interface UsageSummary {
  plan: string;
  period: string;
  features: Record<keyof PlanFeatures, FeatureUsageSummary>;
}

export interface FeatureUsageSummary {
  enabled: boolean;
  limit: number | null;
  used: number;
  remaining: number | null;
  period: string;
  resets_at: Date;
}

// ─── API Request/Response Types ───

export interface CheckoutSessionRequest {
  planSlug: string;
  billingInterval?: BillingInterval;
}

export interface CheckoutSessionResponse {
  checkout_url: string;
  session_id: string;
}

export interface ChangePlanRequest {
  newPlanSlug: string;
  billingInterval?: BillingInterval;
}

export interface SubscriptionResponse {
  subscription: {
    id: string;
    planName: string;
    planSlug: string;
    status: SubscriptionStatus;
    price: SubscriptionPlanDoc["price"];
    annual_price?: SubscriptionPlanDoc["annual_price"];
    one_off_price?: SubscriptionPlanDoc["one_off_price"];
    billingInterval: BillingInterval | null;
    current_period_start: Date | null;
    current_period_end: Date | null;
    cancel_at_period_end: boolean;
  } | null;
  plan?: string;
  message?: string;
}

export interface PlansResponse {
  plans: Array<{
    slug: string;
    name: string;
    price: {
      priceInDollars: number;
      priceInNaira: number;
      priceInEuros: number;
      priceInOtherAfricanCountries: number;
    };
    annual_price: SubscriptionPlanDoc["annual_price"];
    one_off_price?: SubscriptionPlanDoc["one_off_price"];
    supported_billing_intervals: BillingInterval[];
    features: PlanFeatures;
  }>;
}

export interface FeatureRestrictedResponse {
  error: "feature_restricted";
  reason: string;
  feature: keyof PlanFeatures;
  upgrade: MinimalPlan | null;
  usage: {
    limit: number;
    used: number;
    resets_at: Date;
  } | null;
}

// ─── Express Augmentation ───

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  persona: PersonaType;
}

export interface EntitlementInfo {
  feature: keyof PlanFeatures;
  plan: string;
  limit: number | null;
  usage: number;
  remaining: number | undefined;
}

declare global {
  namespace Express {
    interface User extends AuthenticatedUser {
      entitlement?: EntitlementInfo;
      entitlements?: EntitlementMap;
    }
  }
}

// ─── Webhook Types ───

export interface WebhookResult {
  status:
    | "processed"
    | "already_processed"
    | "forwarded"
    | "dead_lettered";
  type?: string;
  /** Resolved project id (multi-project Paystack routing). */
  project?: string;
}

export interface SubscriptionSyncResult {
  synced: boolean;
  reason?: string;
  user_id?: string | null;
  subscription_doc_id?: string | null;
}

export type StripeSubscriptionStatus =
  | "active"
  | "past_due"
  | "canceled"
  | "incomplete"
  | "incomplete_expired"
  | "paused"
  | "unpaid";
