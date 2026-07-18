/**
 * Type extract.
 *
 * paystackRouter.ts imports the `PaystackPlan` shape from this module (a type-only
 * import). The parent application's file is a full controller; this extract keeps
 * just the interface the router depends on, so the router compiles unmodified.
 */
export interface PaystackPlan {
  id: number;
  name: string;
  plan_code: string;
  description: string | null;
  amount: number;
  interval: string;
  send_invoices: boolean;
  send_sms: boolean;
  currency: string;
  active: boolean;
  is_deleted: boolean;
  createdAt: string;
  updatedAt: string;
}
