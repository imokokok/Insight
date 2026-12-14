-- Curated account-domain baseline for the new insight Supabase project.
-- Generated from the old project catalog on 2026-12-06 Asia/Shanghai.
-- This creates schema only. Auth and business data are restored separately.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE SCHEMA IF NOT EXISTS insight_private;
REVOKE ALL ON SCHEMA insight_private FROM PUBLIC, anon, service_role;
GRANT USAGE ON SCHEMA insight_private TO authenticated;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Tables
CREATE TABLE public."api_key_usage" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "api_key_id" uuid NOT NULL,
  "endpoint" character varying(200) NOT NULL,
  "method" character varying(10) DEFAULT 'GET'::character varying NOT NULL,
  "status_code" integer NOT NULL,
  "response_time_ms" integer,
  "ip_address" character varying(45),
  "user_agent" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."api_keys" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "name" character varying(100) NOT NULL,
  "key_hash" character varying(64) NOT NULL,
  "key_prefix" character varying(11) NOT NULL,
  "plan" character varying(20) DEFAULT 'free'::character varying NOT NULL,
  "rate_limit" integer DEFAULT 30 NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "last_used_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "stripe_customer_id" text,
  "stripe_subscription_id" text,
  "budget_monthly" numeric(12,2)
);
CREATE TABLE public."credit_ledger" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "user_id" uuid NOT NULL,
  "api_key_id" uuid,
  "delta" numeric(12,2) NOT NULL,
  "balance_after" numeric(12,2) NOT NULL,
  "metering_key" text NOT NULL,
  "kind" text NOT NULL,
  "ref_id" text,
  "period_month" date,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "source" text,
  "reason" text,
  "request_id" text,
  "meta" jsonb
);
CREATE TABLE public."credit_pending_settlements" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "api_key_id" uuid NOT NULL,
  "cost" numeric(12,2) NOT NULL,
  "metering_key" text NOT NULL,
  "ref" text,
  "source" text,
  "reason" text,
  "request_id" text,
  "meta" jsonb,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."credit_purchases" (
  "id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "credits" numeric(12,2) NOT NULL,
  "price_usd" numeric(12,2) NOT NULL,
  "nowpayments_invoice_id" text,
  "nowpayments_payment_id" text,
  "status" text DEFAULT 'incomplete'::text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."credit_wallet" (
  "user_id" uuid NOT NULL,
  "balance" numeric(12,2) DEFAULT 0 NOT NULL,
  "frozen" numeric(12,2) DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."execution_receipts" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "uid" text,
  "attested" boolean DEFAULT false NOT NULL,
  "attester" text,
  "schema_version" smallint DEFAULT 1 NOT NULL,
  "valid_until" timestamp with time zone,
  "pre_trade_uid" text,
  "source_asset_id" text NOT NULL,
  "destination_asset_id" text NOT NULL,
  "subject_chain_id" integer,
  "settlement_chain_id" integer,
  "action" text,
  "execution_status" text NOT NULL,
  "fill_status" text NOT NULL,
  "quoted_price" double precision,
  "executed_price" double precision,
  "price_delta_bps" integer,
  "max_slippage_bps" integer,
  "slippage_satisfied" boolean,
  "quoted_amount_usd" double precision,
  "executed_amount_usd" double precision,
  "actual_fee_usd" double precision,
  "tx_hash" text NOT NULL,
  "block_number" bigint,
  "executed_at" timestamp with time zone,
  "oracle_data_age_at_exec_seconds" integer,
  "participant_count" integer,
  "required_participant_count" integer,
  "source_group_count" integer,
  "required_source_group_count" integer,
  "independence_satisfied" boolean,
  "mev_risk_bps" integer,
  "reason_codes_hash" text,
  "source" text DEFAULT 'rest'::text NOT NULL,
  "api_key_id" uuid,
  "latency_ms" integer,
  "destination_pre_trade_uid" text,
  "binding_mode" text,
  "environment" text,
  "receipt_payload" jsonb,
  "journey_id" uuid
);
CREATE TABLE public."ops_admin_actions" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "actor_id" text,
  "actor_email" text,
  "action" text NOT NULL,
  "target" text,
  "reason" text,
  "before_state" jsonb,
  "after_state" jsonb
);
CREATE TABLE public."ops_issuance_control" (
  "id" smallint DEFAULT 1 NOT NULL,
  "halted" boolean DEFAULT false NOT NULL,
  "reason" text,
  "changed_by" text,
  "changed_by_email" text,
  "changed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revision" bigint DEFAULT 0 NOT NULL
);
CREATE TABLE public."oracle_watch_checks" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "uid" text,
  "attested" boolean DEFAULT false NOT NULL,
  "attester" text,
  "schema_version" smallint DEFAULT 2 NOT NULL,
  "valid_until" timestamp with time zone,
  "symbol" text NOT NULL,
  "chain" text,
  "subject_chain_id" integer,
  "verdict" text NOT NULL,
  "recommendation" text NOT NULL,
  "reason" text NOT NULL,
  "reason_codes" text[] DEFAULT '{}'::text[] NOT NULL,
  "participant_count" integer NOT NULL,
  "required_participant_count" integer NOT NULL,
  "quorum_satisfied" boolean NOT NULL,
  "source_group_count" integer NOT NULL,
  "required_source_group_count" integer NOT NULL,
  "independence_satisfied" boolean NOT NULL,
  "max_deviation_pct" double precision,
  "agreement" double precision NOT NULL,
  "outlier_count" integer DEFAULT 0 NOT NULL,
  "stale_count" integer DEFAULT 0 NOT NULL,
  "consensus_price" double precision,
  "trust_score" integer NOT NULL,
  "trust_level" text NOT NULL,
  "ml_risk_score" double precision,
  "ml_risk_level" text,
  "source" text DEFAULT 'rest'::text NOT NULL,
  "api_key_id" uuid,
  "latency_ms" integer,
  "window_id" uuid
);
CREATE TABLE public."oracle_watch_windows" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "symbol" text NOT NULL,
  "chain" text,
  "subject_chain_id" integer,
  "status" text DEFAULT 'active'::text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "closed_at" timestamp with time zone,
  "token_hash" text NOT NULL,
  "poll_count" integer DEFAULT 0 NOT NULL,
  "last_poll_at" timestamp with time zone,
  "payment_method" text NOT NULL,
  "api_key_id" uuid,
  "poll_cap" integer DEFAULT 48 NOT NULL,
  "min_poll_interval_seconds" integer DEFAULT 1800 NOT NULL
);
CREATE TABLE public."position_lifecycles" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "symbol" text NOT NULL,
  "chain" text,
  "subject_chain_id" integer,
  "status" text DEFAULT 'active'::text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "closed_at" timestamp with time zone,
  "token_hash" text NOT NULL,
  "guard_budget" integer DEFAULT 4 NOT NULL,
  "guard_used" integer DEFAULT 0 NOT NULL,
  "receipt_state" text DEFAULT 'available'::text NOT NULL,
  "receipt_uid" text,
  "window_id" uuid,
  "payment_method" text NOT NULL,
  "api_key_id" uuid
);
CREATE TABLE public."pre_trade_checks" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "asset" text NOT NULL,
  "chain_id" integer NOT NULL,
  "action" text NOT NULL,
  "trade_amount_usd" numeric(20,2) NOT NULL,
  "target_providers" text[],
  "api_key_id" uuid,
  "verdict" text NOT NULL,
  "consensus_price" numeric(24,8),
  "max_deviation_pct" numeric(10,4),
  "manipulation_risk_score" numeric(5,4),
  "stale_data_risk" boolean,
  "cross_provider_agreement" numeric(5,4),
  "recommended_max_position_usd" numeric(20,2),
  "participant_count" integer,
  "provider_prices" jsonb,
  "provider_deviations" jsonb,
  "provider_freshness" jsonb,
  "depeg_warnings" jsonb,
  "warnings" text[],
  "contributing_factors" jsonb,
  "latency_ms" integer,
  "protocol_id" text,
  "protocol_safety" jsonb,
  "outcome_label" boolean,
  "outcome" jsonb,
  "outcome_evaluated_at" timestamp with time zone,
  "ml_score" double precision,
  "ml_model_version" text,
  "signed" boolean DEFAULT false NOT NULL,
  "attestation_uid" text,
  "attester" text,
  "schema_version" integer,
  "coverage_status" text,
  "unresolved_asset" text,
  "ml_score_1h" double precision,
  "ml_score_6h" double precision,
  "ml_risk_level" text,
  "ml_medium_threshold" double precision,
  "ml_high_threshold" double precision,
  "ml_feature_vector" jsonb,
  "feature_schema_version" smallint,
  "label_spec_version" smallint,
  "outcome_label_1h" boolean,
  "outcome_1h" jsonb,
  "outcome_label_6h" boolean,
  "outcome_6h" jsonb,
  "request_id" text,
  "workflow_tag" text,
  "baseline_verdict" text,
  "baseline_version" text,
  "assessment_scope" jsonb,
  "sizing_basis" jsonb,
  "decision_input_assessment" jsonb,
  "decision_input_gate" jsonb,
  "journey_id" uuid
);
CREATE TABLE public."pre_trade_workflow_reviews" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "check_id" uuid NOT NULL,
  "reviewer_id" uuid NOT NULL,
  "status" text NOT NULL,
  "reason" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."processed_webhook_events" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "provider" text NOT NULL,
  "event_id" text NOT NULL,
  "event_type" text NOT NULL,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "attempts" integer DEFAULT 1 NOT NULL,
  "payload" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_id" uuid,
  "lease_expires_at" timestamp with time zone
);
CREATE TABLE public."subscriptions" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "stripe_customer_id" text,
  "stripe_subscription_id" text,
  "plan" text NOT NULL,
  "status" text NOT NULL,
  "interval" text NOT NULL,
  "current_period_start" timestamp with time zone NOT NULL,
  "current_period_end" timestamp with time zone NOT NULL,
  "cancel_at_period_end" boolean DEFAULT false NOT NULL,
  "trial_ends_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "nowpayments_invoice_id" text,
  "nowpayments_payment_id" text,
  "payment_provider" text DEFAULT 'nowpayments'::text NOT NULL
);
CREATE TABLE public."telegram_account_links" (
  "telegram_user_id" text NOT NULL,
  "user_id" uuid NOT NULL,
  "linked_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."telegram_link_challenges" (
  "challenge_hash" text NOT NULL,
  "telegram_user_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "claimed_at" timestamp with time zone
);
CREATE TABLE public."trade_journeys" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "request_id" text NOT NULL,
  "kind" text NOT NULL,
  "source" text NOT NULL,
  "action" text NOT NULL,
  "source_asset" text NOT NULL,
  "destination_asset" text,
  "subject_chain_id" integer NOT NULL,
  "settlement_chain_id" integer,
  "declared_notional_usd" numeric(20,2) NOT NULL,
  "venue_claim" text,
  "router_claim" text,
  "source_pre_trade_uid" text,
  "destination_pre_trade_uid" text,
  "valid_until" timestamp with time zone,
  "execution_state" text DEFAULT 'check_issued'::text NOT NULL,
  "outcome_reason" text,
  "outcome_reported_at" timestamp with time zone,
  "receipt_credit_state" text DEFAULT 'not_available'::text NOT NULL,
  "receipt_uid" text,
  "payment_request_id" text,
  "payer" text,
  "payment_network" text,
  "payment_tx_hash" text,
  "outcome_token_hash" text NOT NULL,
  "acquisition_source" text DEFAULT 'unknown'::text NOT NULL
);
CREATE TABLE public."user_profiles" (
  "id" uuid NOT NULL,
  "display_name" text,
  "preferences" jsonb DEFAULT '{"theme": "dark", "language": "zh-CN", "default_chain": "ethereum", "chart_settings": {"auto_refresh": true, "refresh_interval": 30000, "show_confidence_interval": true}, "default_oracle": "chainlink", "default_symbol": "BTC/USD", "default_currency": "USD", "default_time_range": "24h", "auto_refresh_interval": 30}'::jsonb,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "avatar_url" text,
  "trial_claimed_at" timestamp with time zone
);
CREATE TABLE public."x402_settlements" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "request_id" text NOT NULL,
  "status" text NOT NULL,
  "tx_hash" text,
  "payer" text,
  "amount_usdc" numeric(20,6),
  "network" text,
  "asset" text,
  "verdict" text,
  "error_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "surface" text DEFAULT 'legacy'::text NOT NULL,
  "resource" text,
  "response_time_ms" integer,
  "protocol" text DEFAULT 'x402'::text NOT NULL,
  "acquisition_source" text DEFAULT 'unknown'::text NOT NULL
);

-- Constraints
ALTER TABLE public."api_key_usage" ADD CONSTRAINT "api_key_usage_pkey" PRIMARY KEY (id);
ALTER TABLE public."api_keys" ADD CONSTRAINT "api_keys_key_hash_key" UNIQUE (key_hash);
ALTER TABLE public."api_keys" ADD CONSTRAINT "api_keys_pkey" PRIMARY KEY (id);
ALTER TABLE public."api_keys" ADD CONSTRAINT "api_keys_plan_check" CHECK (plan::text = ANY (ARRAY['developer'::character varying, 'team'::character varying, 'scale'::character varying, 'enterprise'::character varying]::text[]));
ALTER TABLE public."credit_ledger" ADD CONSTRAINT "credit_ledger_kind_check" CHECK (kind = ANY (ARRAY['topup'::text, 'usage'::text, 'refund'::text, 'grant'::text, 'waiver'::text]));
ALTER TABLE public."credit_ledger" ADD CONSTRAINT "credit_ledger_metering_key_key" UNIQUE (metering_key);
ALTER TABLE public."credit_ledger" ADD CONSTRAINT "credit_ledger_pkey" PRIMARY KEY (id);
ALTER TABLE public."credit_ledger" ADD CONSTRAINT "credit_ledger_source_check" CHECK (source IS NULL OR (source = ANY (ARRAY['signup'::text, 'x402'::text, 'subscription'::text, 'wallet'::text, 'free'::text])));
ALTER TABLE public."credit_pending_settlements" ADD CONSTRAINT "credit_pending_settlements_metering_key_key" UNIQUE (metering_key);
ALTER TABLE public."credit_pending_settlements" ADD CONSTRAINT "credit_pending_settlements_pkey" PRIMARY KEY (id);
ALTER TABLE public."credit_pending_settlements" ADD CONSTRAINT "credit_pending_settlements_status_check" CHECK (status = ANY (ARRAY['pending'::text, 'settled'::text, 'abandoned'::text]));
ALTER TABLE public."credit_purchases" ADD CONSTRAINT "credit_purchases_credits_positive" CHECK (credits > 0::numeric) NOT VALID;
ALTER TABLE public."credit_purchases" ADD CONSTRAINT "credit_purchases_pkey" PRIMARY KEY (id);
ALTER TABLE public."credit_purchases" ADD CONSTRAINT "credit_purchases_price_positive" CHECK (price_usd > 0::numeric) NOT VALID;
ALTER TABLE public."credit_purchases" ADD CONSTRAINT "credit_purchases_status_check" CHECK (status = ANY (ARRAY['incomplete'::text, 'paid'::text, 'canceled'::text]));
ALTER TABLE public."credit_wallet" ADD CONSTRAINT "credit_wallet_pkey" PRIMARY KEY (user_id);
ALTER TABLE public."execution_receipts" ADD CONSTRAINT "execution_receipts_execution_status_check" CHECK (execution_status = ANY (ARRAY['FAITHFUL'::text, 'DEVIATED'::text, 'NOT_EXECUTED'::text, 'UNDETERMINED'::text]));
ALTER TABLE public."execution_receipts" ADD CONSTRAINT "execution_receipts_fill_status_check" CHECK (fill_status = ANY (ARRAY['FULL'::text, 'PARTIAL'::text, 'REVERTED'::text, 'FAILED'::text]));
ALTER TABLE public."execution_receipts" ADD CONSTRAINT "execution_receipts_pkey" PRIMARY KEY (id);
ALTER TABLE public."execution_receipts" ADD CONSTRAINT "execution_receipts_source_check" CHECK (source = ANY (ARRAY['rest'::text, 'mcp'::text, 'sample'::text, 'collector'::text]));
ALTER TABLE public."ops_admin_actions" ADD CONSTRAINT "ops_admin_actions_pkey" PRIMARY KEY (id);
ALTER TABLE public."ops_issuance_control" ADD CONSTRAINT "ops_issuance_control_id_check" CHECK (id = 1);
ALTER TABLE public."ops_issuance_control" ADD CONSTRAINT "ops_issuance_control_pkey" PRIMARY KEY (id);
ALTER TABLE public."oracle_watch_checks" ADD CONSTRAINT "oracle_watch_checks_pkey" PRIMARY KEY (id);
ALTER TABLE public."oracle_watch_checks" ADD CONSTRAINT "oracle_watch_checks_recommendation_check" CHECK (recommendation = ANY (ARRAY['proceed'::text, 'proceed_with_caution'::text, 'halt'::text]));
ALTER TABLE public."oracle_watch_checks" ADD CONSTRAINT "oracle_watch_checks_source_check" CHECK (source = ANY (ARRAY['rest'::text, 'mcp'::text, 'sample'::text, 'collector'::text]));
ALTER TABLE public."oracle_watch_checks" ADD CONSTRAINT "oracle_watch_checks_verdict_check" CHECK (verdict = ANY (ARRAY['normal'::text, 'caution'::text, 'danger'::text]));
ALTER TABLE public."oracle_watch_windows" ADD CONSTRAINT "oracle_watch_windows_payment_method_check" CHECK (payment_method = ANY (ARRAY['x402'::text, 'credits'::text]));
ALTER TABLE public."oracle_watch_windows" ADD CONSTRAINT "oracle_watch_windows_pkey" PRIMARY KEY (id);
ALTER TABLE public."oracle_watch_windows" ADD CONSTRAINT "oracle_watch_windows_status_check" CHECK (status = ANY (ARRAY['active'::text, 'closed'::text]));
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_guard_budget_check" CHECK (guard_budget >= 0);
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_guard_used_check" CHECK (guard_used >= 0);
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_payment_method_check" CHECK (payment_method = ANY (ARRAY['x402'::text, 'credits'::text]));
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_pkey" PRIMARY KEY (id);
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_receipt_state_check" CHECK (receipt_state = ANY (ARRAY['available'::text, 'consumed'::text]));
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_status_check" CHECK (status = ANY (ARRAY['active'::text, 'closed'::text]));
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_action_check" CHECK (action = ANY (ARRAY['swap'::text, 'borrow'::text, 'lend'::text, 'liquidate'::text, 'repay'::text]));
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_baseline_verdict_check" CHECK (baseline_verdict = ANY (ARRAY['allow'::text, 'alert'::text, 'block'::text, 'unknown'::text]));
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_coverage_status_check" CHECK (coverage_status IS NULL OR (coverage_status = ANY (ARRAY['SUFFICIENT'::text, 'INSUFFICIENT'::text])));
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_ml_risk_level_check" CHECK (ml_risk_level IS NULL OR (ml_risk_level = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text])));
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_pkey" PRIMARY KEY (id);
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_verdict_check" CHECK (verdict = ANY (ARRAY['PASS'::text, 'CAUTION'::text, 'DANGER'::text, 'BLOCK'::text]));
ALTER TABLE public."pre_trade_workflow_reviews" ADD CONSTRAINT "pre_trade_workflow_reviews_pkey" PRIMARY KEY (id);
ALTER TABLE public."pre_trade_workflow_reviews" ADD CONSTRAINT "pre_trade_workflow_reviews_reason_check" CHECK (char_length(reason) >= 1 AND char_length(reason) <= 2000);
ALTER TABLE public."pre_trade_workflow_reviews" ADD CONSTRAINT "pre_trade_workflow_reviews_status_check" CHECK (status = ANY (ARRAY['useful'::text, 'false_positive'::text, 'missed_event'::text, 'inconclusive'::text]));
ALTER TABLE public."processed_webhook_events" ADD CONSTRAINT "processed_webhook_events_pkey" PRIMARY KEY (id);
ALTER TABLE public."processed_webhook_events" ADD CONSTRAINT "processed_webhook_events_provider_event_id_key" UNIQUE (provider, event_id);
ALTER TABLE public."processed_webhook_events" ADD CONSTRAINT "processed_webhook_events_status_check" CHECK (status = ANY (ARRAY['pending'::text, 'completed'::text, 'failed'::text]));
ALTER TABLE public."subscriptions" ADD CONSTRAINT "subscriptions_interval_check" CHECK ("interval" = ANY (ARRAY['month'::text, 'year'::text]));
ALTER TABLE public."subscriptions" ADD CONSTRAINT "subscriptions_pkey" PRIMARY KEY (id);
ALTER TABLE public."subscriptions" ADD CONSTRAINT "subscriptions_plan_check" CHECK (plan = ANY (ARRAY['developer'::text, 'team'::text, 'scale'::text, 'enterprise'::text]));
ALTER TABLE public."subscriptions" ADD CONSTRAINT "subscriptions_status_check" CHECK (status = ANY (ARRAY['trialing'::text, 'active'::text, 'past_due'::text, 'canceled'::text, 'incomplete'::text, 'incomplete_expired'::text, 'unpaid'::text]));
ALTER TABLE public."subscriptions" ADD CONSTRAINT "subscriptions_stripe_subscription_id_key" UNIQUE (stripe_subscription_id);
ALTER TABLE public."telegram_account_links" ADD CONSTRAINT "telegram_account_links_pkey" PRIMARY KEY (telegram_user_id);
ALTER TABLE public."telegram_account_links" ADD CONSTRAINT "telegram_account_links_telegram_user_id_check" CHECK (telegram_user_id ~ '^[0-9]{1,24}$'::text);
ALTER TABLE public."telegram_account_links" ADD CONSTRAINT "telegram_account_links_user_id_key" UNIQUE (user_id);
ALTER TABLE public."telegram_link_challenges" ADD CONSTRAINT "telegram_link_challenges_challenge_hash_check" CHECK (challenge_hash ~ '^[0-9a-f]{64}$'::text);
ALTER TABLE public."telegram_link_challenges" ADD CONSTRAINT "telegram_link_challenges_pkey" PRIMARY KEY (challenge_hash);
ALTER TABLE public."telegram_link_challenges" ADD CONSTRAINT "telegram_link_challenges_telegram_user_id_check" CHECK (telegram_user_id ~ '^[0-9]{1,24}$'::text);
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_acquisition_source_check" CHECK (acquisition_source = ANY (ARRAY['direct'::text, 'docs'::text, 'bazaar'::text, 'mcp'::text, 'sdk'::text, 'skill'::text, 'wallet_mcp'::text, 'sendaifun'::text, 'solana_directory'::text, 'unknown'::text]));
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_action_check" CHECK (action = ANY (ARRAY['swap'::text, 'borrow'::text, 'lend'::text, 'liquidate'::text, 'repay'::text]));
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_check" CHECK (kind <> 'swap_intent'::text OR destination_asset IS NOT NULL);
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_check1" CHECK (kind = 'swap_intent'::text OR destination_pre_trade_uid IS NULL);
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_declared_notional_usd_check" CHECK (declared_notional_usd > 0::numeric);
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_execution_state_check" CHECK (execution_state = ANY (ARRAY['check_issued'::text, 'receipt_claiming'::text, 'receipt_issued'::text, 'not_executed_reported'::text, 'expired_unknown'::text]));
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_kind_check" CHECK (kind = ANY (ARRAY['pre_trade'::text, 'swap_intent'::text]));
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_pkey" PRIMARY KEY (id);
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_receipt_credit_state_check" CHECK (receipt_credit_state = ANY (ARRAY['not_available'::text, 'pending_settlement'::text, 'available'::text, 'claiming'::text, 'consumed'::text, 'void'::text]));
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_request_id_key" UNIQUE (request_id);
ALTER TABLE public."trade_journeys" ADD CONSTRAINT "trade_journeys_source_check" CHECK (source = ANY (ARRAY['rest'::text, 'mcp'::text, 'sdk'::text]));
ALTER TABLE public."user_profiles" ADD CONSTRAINT "user_profiles_pkey" PRIMARY KEY (id);
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_acquisition_source_check" CHECK (acquisition_source = ANY (ARRAY['direct'::text, 'docs'::text, 'bazaar'::text, 'mcp'::text, 'sdk'::text, 'skill'::text, 'wallet_mcp'::text, 'sendaifun'::text, 'solana_directory'::text, 'unknown'::text]));
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_network_check" CHECK (network IS NULL OR (network = ANY (ARRAY['eip155:84532'::text, 'eip155:8453'::text, 'eip155:1'::text, 'eip155:10'::text, 'eip155:42161'::text, 'eip155:137'::text, 'eip155:43114'::text, 'eip155:1329'::text, 'eip155:196'::text, 'eip155:143'::text, 'eip155:56'::text, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'::text, 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'::text])));
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_pkey" PRIMARY KEY (id);
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_protocol_check" CHECK (protocol = ANY (ARRAY['x402'::text, 'mpp'::text]));
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_response_time_ms_check" CHECK (response_time_ms IS NULL OR response_time_ms >= 0);
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_status_check" CHECK (status = ANY (ARRAY['quote_issued'::text, 'payment_rejected'::text, 'payment_verified'::text, 'business_failed'::text, 'business_succeeded'::text, 'settled'::text, 'settlement_failed'::text, 'verify_failed'::text]));
ALTER TABLE public."x402_settlements" ADD CONSTRAINT "x402_settlements_surface_check" CHECK (surface = ANY (ARRAY['rest'::text, 'mcp'::text, 'legacy'::text]));
ALTER TABLE public."api_key_usage" ADD CONSTRAINT "api_key_usage_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE;
ALTER TABLE public."api_keys" ADD CONSTRAINT "api_keys_user_id_fkey" FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public."credit_ledger" ADD CONSTRAINT "credit_ledger_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE public."credit_ledger" ADD CONSTRAINT "credit_ledger_user_id_fkey" FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public."credit_pending_settlements" ADD CONSTRAINT "credit_pending_settlements_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE;
ALTER TABLE public."credit_purchases" ADD CONSTRAINT "credit_purchases_user_id_fkey" FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public."credit_wallet" ADD CONSTRAINT "credit_wallet_user_id_fkey" FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public."execution_receipts" ADD CONSTRAINT "execution_receipts_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE public."execution_receipts" ADD CONSTRAINT "execution_receipts_journey_id_fkey" FOREIGN KEY (journey_id) REFERENCES trade_journeys(id) ON DELETE SET NULL;
ALTER TABLE public."oracle_watch_checks" ADD CONSTRAINT "oracle_watch_checks_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE public."oracle_watch_checks" ADD CONSTRAINT "oracle_watch_checks_window_id_fkey" FOREIGN KEY (window_id) REFERENCES oracle_watch_windows(id) ON DELETE SET NULL;
ALTER TABLE public."oracle_watch_windows" ADD CONSTRAINT "oracle_watch_windows_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE public."position_lifecycles" ADD CONSTRAINT "position_lifecycles_window_id_fkey" FOREIGN KEY (window_id) REFERENCES oracle_watch_windows(id) ON DELETE CASCADE;
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_api_key_id_fkey" FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE public."pre_trade_checks" ADD CONSTRAINT "pre_trade_checks_journey_id_fkey" FOREIGN KEY (journey_id) REFERENCES trade_journeys(id) ON DELETE SET NULL;
ALTER TABLE public."pre_trade_workflow_reviews" ADD CONSTRAINT "pre_trade_workflow_reviews_check_id_fkey" FOREIGN KEY (check_id) REFERENCES pre_trade_checks(id) ON DELETE CASCADE;
ALTER TABLE public."subscriptions" ADD CONSTRAINT "subscriptions_user_id_fkey" FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public."telegram_account_links" ADD CONSTRAINT "telegram_account_links_user_id_fkey" FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public."user_profiles" ADD CONSTRAINT "user_profiles_id_fkey" FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;

-- Secondary indexes
CREATE INDEX idx_api_key_usage_created_at ON public.api_key_usage USING btree (created_at DESC);
CREATE INDEX idx_api_key_usage_key_time ON public.api_key_usage USING btree (api_key_id, created_at DESC);
CREATE INDEX idx_api_keys_active ON public.api_keys USING btree (is_active) WHERE (is_active = true);
CREATE INDEX idx_api_keys_expires_at ON public.api_keys USING btree (expires_at) WHERE (expires_at IS NOT NULL);
CREATE INDEX idx_api_keys_key_hash ON public.api_keys USING btree (key_hash) WHERE (is_active = true);
CREATE INDEX idx_api_keys_non_enterprise_plan ON public.api_keys USING btree (plan) WHERE ((plan)::text <> 'enterprise'::text);
CREATE INDEX idx_api_keys_stripe_subscription ON public.api_keys USING btree (stripe_subscription_id) WHERE (stripe_subscription_id IS NOT NULL);
CREATE INDEX idx_api_keys_user_id ON public.api_keys USING btree (user_id);
CREATE INDEX credit_ledger_api_key_idx ON public.credit_ledger USING btree (api_key_id);
CREATE INDEX credit_ledger_request_id_idx ON public.credit_ledger USING btree (request_id);
CREATE INDEX credit_ledger_user_month_idx ON public.credit_ledger USING btree (user_id, period_month);
CREATE INDEX idx_credit_ledger_created_at ON public.credit_ledger USING btree (created_at);
CREATE INDEX credit_pending_settlements_status_idx ON public.credit_pending_settlements USING btree (status, id);
CREATE UNIQUE INDEX idx_credit_purchases_invoice ON public.credit_purchases USING btree (nowpayments_invoice_id) WHERE (nowpayments_invoice_id IS NOT NULL);
CREATE INDEX execution_receipts_attested_ts_idx ON public.execution_receipts USING btree (attested, created_at DESC);
CREATE INDEX execution_receipts_destination_pre_trade_uid_idx ON public.execution_receipts USING btree (destination_pre_trade_uid) WHERE (destination_pre_trade_uid IS NOT NULL);
CREATE INDEX execution_receipts_deviated_idx ON public.execution_receipts USING btree (created_at DESC) WHERE ((execution_status = 'DEVIATED'::text) OR (execution_status = 'UNDETERMINED'::text));
CREATE UNIQUE INDEX execution_receipts_journey_id_key ON public.execution_receipts USING btree (journey_id) WHERE (journey_id IS NOT NULL);
CREATE INDEX execution_receipts_pre_trade_uid_idx ON public.execution_receipts USING btree (pre_trade_uid) WHERE (pre_trade_uid IS NOT NULL);
CREATE INDEX execution_receipts_ts_idx ON public.execution_receipts USING btree (created_at DESC);
CREATE INDEX execution_receipts_tx_hash_idx ON public.execution_receipts USING btree (tx_hash);
CREATE UNIQUE INDEX execution_receipts_uid_key ON public.execution_receipts USING btree (uid);
CREATE INDEX ops_admin_actions_action_created_idx ON public.ops_admin_actions USING btree (action, created_at DESC);
CREATE INDEX ops_admin_actions_created_idx ON public.ops_admin_actions USING btree (created_at DESC);
CREATE INDEX oracle_watch_checks_attested_ts_idx ON public.oracle_watch_checks USING btree (attested, created_at DESC);
CREATE INDEX oracle_watch_checks_halt_idx ON public.oracle_watch_checks USING btree (created_at DESC) WHERE (recommendation = 'halt'::text);
CREATE INDEX oracle_watch_checks_symbol_chain_ts_idx ON public.oracle_watch_checks USING btree (symbol, chain, created_at DESC);
CREATE INDEX oracle_watch_checks_ts_idx ON public.oracle_watch_checks USING btree (created_at DESC);
CREATE UNIQUE INDEX oracle_watch_checks_uid_key ON public.oracle_watch_checks USING btree (uid) WHERE (uid IS NOT NULL);
CREATE INDEX oracle_watch_checks_window_idx ON public.oracle_watch_checks USING btree (window_id, created_at) WHERE (window_id IS NOT NULL);
CREATE INDEX oracle_watch_windows_active_expiry_idx ON public.oracle_watch_windows USING btree (status, expires_at);
CREATE INDEX position_lifecycles_active_expiry_idx ON public.position_lifecycles USING btree (status, expires_at);
CREATE INDEX idx_pre_trade_checks_api_key ON public.pre_trade_checks USING btree (api_key_id) WHERE (api_key_id IS NOT NULL);
CREATE INDEX idx_pre_trade_checks_asset_chain ON public.pre_trade_checks USING btree (asset, chain_id, created_at DESC);
CREATE INDEX idx_pre_trade_checks_attestation_uid ON public.pre_trade_checks USING btree (attestation_uid) WHERE (attestation_uid IS NOT NULL);
CREATE INDEX idx_pre_trade_checks_created_at ON public.pre_trade_checks USING btree (created_at DESC);
CREATE INDEX idx_pre_trade_checks_decision_input_status ON public.pre_trade_checks USING btree (((decision_input_assessment ->> 'status'::text)), created_at DESC) WHERE (decision_input_assessment IS NOT NULL);
CREATE INDEX idx_pre_trade_checks_ml_contract ON public.pre_trade_checks USING btree (ml_model_version, label_spec_version, created_at DESC) WHERE ((ml_score IS NOT NULL) AND (outcome_label IS NOT NULL));
CREATE INDEX idx_pre_trade_checks_outcome_pending ON public.pre_trade_checks USING btree (created_at) WHERE (outcome_evaluated_at IS NULL);
CREATE INDEX idx_pre_trade_checks_unsigned ON public.pre_trade_checks USING btree (created_at DESC) WHERE (signed = false);
CREATE INDEX idx_pre_trade_checks_verdict ON public.pre_trade_checks USING btree (verdict) WHERE (verdict = ANY (ARRAY['DANGER'::text, 'BLOCK'::text]));
CREATE INDEX idx_pre_trade_workflow_time ON public.pre_trade_checks USING btree (api_key_id, workflow_tag, created_at DESC);
CREATE INDEX pre_trade_checks_journey_id_idx ON public.pre_trade_checks USING btree (journey_id) WHERE (journey_id IS NOT NULL);
CREATE INDEX idx_pre_trade_workflow_reviews_check ON public.pre_trade_workflow_reviews USING btree (check_id, created_at DESC);
CREATE INDEX idx_processed_webhook_events_lookup ON public.processed_webhook_events USING btree (provider, event_id);
CREATE UNIQUE INDEX idx_subscriptions_nowpayments_invoice ON public.subscriptions USING btree (nowpayments_invoice_id) WHERE (nowpayments_invoice_id IS NOT NULL);
CREATE INDEX idx_subscriptions_nowpayments_payment ON public.subscriptions USING btree (nowpayments_payment_id) WHERE (nowpayments_payment_id IS NOT NULL);
CREATE INDEX idx_subscriptions_status ON public.subscriptions USING btree (status);
CREATE INDEX idx_subscriptions_user ON public.subscriptions USING btree (user_id);
CREATE INDEX telegram_link_challenges_expiry_idx ON public.telegram_link_challenges USING btree (expires_at);
CREATE INDEX idx_trade_journeys_acquisition_source_created_at ON public.trade_journeys USING btree (acquisition_source, created_at DESC);
CREATE INDEX trade_journeys_created_at_idx ON public.trade_journeys USING btree (created_at DESC);
CREATE INDEX trade_journeys_execution_state_idx ON public.trade_journeys USING btree (execution_state, created_at DESC);
CREATE INDEX trade_journeys_payer_idx ON public.trade_journeys USING btree (payer, created_at DESC) WHERE (payer IS NOT NULL);
CREATE INDEX trade_journeys_source_pre_trade_uid_idx ON public.trade_journeys USING btree (source_pre_trade_uid) WHERE (source_pre_trade_uid IS NOT NULL);
CREATE INDEX idx_x402_settlements_acquisition_source_created_at ON public.x402_settlements USING btree (acquisition_source, created_at DESC);
CREATE INDEX idx_x402_settlements_created_at ON public.x402_settlements USING btree (created_at DESC);
CREATE INDEX idx_x402_settlements_protocol_created_at ON public.x402_settlements USING btree (protocol, created_at DESC);
CREATE INDEX idx_x402_settlements_request ON public.x402_settlements USING btree (request_id);
CREATE INDEX idx_x402_settlements_status_created_at ON public.x402_settlements USING btree (status, created_at DESC);
CREATE INDEX idx_x402_settlements_surface_resource_created_at ON public.x402_settlements USING btree (surface, resource, created_at DESC);

-- RLS helper and RPC implementations
CREATE OR REPLACE FUNCTION insight_private.owns_api_key(p_api_key_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT p_api_key_id IS NOT NULL
    AND auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.api_keys AS key
      WHERE key.id = p_api_key_id AND key.user_id = auth.uid()
    );
$function$;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_product_lifecycle_cap()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  active_count integer;
BEGIN
  IF NEW.api_key_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('product-lifecycle-cap:' || NEW.api_key_id::text, 0)
  );

  SELECT count(*) INTO active_count
  FROM public.position_lifecycles
  WHERE api_key_id = NEW.api_key_id
    AND status = 'active'
    AND expires_at > now();

  IF active_count >= 3 THEN
    RAISE EXCEPTION 'product_concurrency_limit: open_lifecycles limit 3 reached for api key %', NEW.api_key_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_processed_webhook_events_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_subscriptions_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.top_up_credits(p_user_id uuid, p_amount numeric, p_metering_key text, p_kind text, p_ref text DEFAULT NULL::text, p_source text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_request_id text DEFAULT NULL::text, p_meta jsonb DEFAULT NULL::jsonb)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_balance numeric;
BEGIN
  IF p_amount = 0 THEN RETURN 0; END IF;

  PERFORM "public"."ensure_credit_wallet"(p_user_id);

  IF EXISTS (SELECT 1 FROM "public"."credit_ledger" WHERE "metering_key" = p_metering_key) THEN
    RETURN (SELECT "balance" FROM "public"."credit_wallet" WHERE "user_id" = p_user_id);
  END IF;

  UPDATE "public"."credit_wallet"
     SET "balance" = "balance" + p_amount, "updated_at" = now()
   WHERE "user_id" = p_user_id
   RETURNING "balance" INTO v_balance;

  INSERT INTO "public"."credit_ledger"
    ("user_id","delta","balance_after","metering_key","kind","ref_id",
     "source","reason","request_id","meta")
  VALUES (p_user_id, p_amount, v_balance, p_metering_key, p_kind, p_ref,
     p_source, p_reason, p_request_id, p_meta);

  RETURN v_balance;
END;
$function$;
CREATE OR REPLACE FUNCTION public.ensure_credit_wallet(p_user_id uuid)
 RETURNS credit_wallet
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  INSERT INTO "public"."credit_wallet" ("user_id","balance","frozen")
  VALUES (p_user_id, 0, 0)
  ON CONFLICT ("user_id") DO NOTHING;
  SELECT * FROM "public"."credit_wallet" WHERE "user_id" = p_user_id;
$function$;
CREATE OR REPLACE FUNCTION public.add_monthly_credits()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  v_count integer := 0;
  v_grant numeric;
  v_key text;
  v_ref text;
BEGIN
  FOR r IN
    SELECT s.id, s.user_id, s.plan, s.interval
      FROM "public"."subscriptions" s
     WHERE s.status = 'active'
       AND s.current_period_end >= now()
  LOOP
    v_grant := CASE r.plan
      WHEN 'developer' THEN 25000
      WHEN 'team'      THEN 120000
      WHEN 'scale'     THEN 500000
      ELSE 0 END;
    IF v_grant > 0 THEN
      IF r.interval = 'year' THEN
        v_key := 'grant:' || r.user_id || ':sub:' || r.id || ':' || to_char(now(), 'YYYY-MM');
        v_ref := r.plan || ' monthly allowance';
      ELSE
        v_key := 'grant:' || r.user_id || ':sub:' || r.id;
        v_ref := r.plan || ' cycle allowance';
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM "public"."credit_ledger" WHERE "metering_key" = v_key
      ) THEN
        PERFORM "public"."top_up_credits"(
          r.user_id, v_grant, v_key, 'grant', v_ref,
          'subscription', 'monthly_grant', NULL, NULL
        );
        v_count := v_count + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN v_count;
END;
$function$;
CREATE OR REPLACE FUNCTION public.claim_telegram_account_link(p_challenge_hash text, p_user_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_telegram_user_id text;
BEGIN
  SELECT c.telegram_user_id
    INTO v_telegram_user_id
    FROM public.telegram_link_challenges AS c
   WHERE c.challenge_hash = p_challenge_hash
     AND c.claimed_at IS NULL
     AND c.expires_at > now()
   FOR UPDATE;

  IF v_telegram_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.telegram_account_links AS l
     WHERE l.telegram_user_id = v_telegram_user_id OR l.user_id = p_user_id
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.telegram_account_links (telegram_user_id, user_id)
  VALUES (v_telegram_user_id, p_user_id);

  UPDATE public.telegram_link_challenges
     SET claimed_at = now()
   WHERE challenge_hash = p_challenge_hash;

  RETURN v_telegram_user_id;
END;
$function$;
CREATE OR REPLACE FUNCTION public.claim_webhook_event(p_provider text, p_event_id text, p_event_type text, p_payload jsonb, p_lease_seconds integer DEFAULT 300)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_lease_id uuid := gen_random_uuid();
  v_claimed_lease_id uuid;
  v_status text;
BEGIN
  IF p_provider IS NULL OR btrim(p_provider) = '' OR
     p_event_id IS NULL OR btrim(p_event_id) = '' OR
     p_event_type IS NULL OR btrim(p_event_type) = '' THEN
    RAISE EXCEPTION 'provider, event_id, and event_type are required';
  END IF;

  IF p_lease_seconds < 1 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'lease duration must be between 1 and 3600 seconds';
  END IF;

  INSERT INTO public.processed_webhook_events (
    provider,
    event_id,
    event_type,
    status,
    attempts,
    payload,
    lease_id,
    lease_expires_at
  )
  VALUES (
    p_provider,
    p_event_id,
    p_event_type,
    'pending',
    1,
    p_payload,
    v_lease_id,
    now() + make_interval(secs => p_lease_seconds)
  )
  ON CONFLICT (provider, event_id) DO NOTHING
  RETURNING processed_webhook_events.lease_id INTO v_claimed_lease_id;

  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'acquired', 'leaseId', v_claimed_lease_id);
  END IF;

  -- Only a failed attempt or an expired legacy/current lease may be replaced.
  -- This UPDATE obtains the row lock and rechecks the predicate after waiting,
  -- so concurrent claimants cannot both succeed.
  UPDATE public.processed_webhook_events
     SET status = 'pending',
         attempts = attempts + 1,
         event_type = p_event_type,
         payload = p_payload,
         lease_id = v_lease_id,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         updated_at = now()
   WHERE provider = p_provider
     AND event_id = p_event_id
     AND (
       status = 'failed' OR
       (status = 'pending' AND (lease_expires_at IS NULL OR lease_expires_at <= now()))
     )
  RETURNING processed_webhook_events.lease_id INTO v_claimed_lease_id;

  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'acquired', 'leaseId', v_claimed_lease_id);
  END IF;

  SELECT status
    INTO v_status
    FROM public.processed_webhook_events
   WHERE provider = p_provider
     AND event_id = p_event_id;

  IF v_status = 'completed' THEN
    RETURN jsonb_build_object('outcome', 'completed', 'leaseId', NULL);
  END IF;

  RETURN jsonb_build_object('outcome', 'busy', 'leaseId', NULL);
END;
$function$;
CREATE OR REPLACE FUNCTION public.consume_credits(p_key_id uuid, p_cost numeric, p_metering_key text, p_ref text, p_source text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_request_id text DEFAULT NULL::text, p_meta jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user uuid;
  v_plan text;
  v_budget numeric;
  v_used numeric;
  v_balance numeric;
  v_frozen numeric;
  v_month date := date_trunc('month', now())::date;
BEGIN
  SELECT "user_id", "plan", "budget_monthly" INTO v_user, v_plan, v_budget
    FROM "public"."api_keys" WHERE "id" = p_key_id;
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'KEY_NOT_FOUND');
  END IF;

  PERFORM "public"."ensure_credit_wallet"(v_user);

  -- Row lock: serialize all charges for this user (see 0042).
  SELECT "balance", "frozen" INTO v_balance, v_frozen
    FROM "public"."credit_wallet"
   WHERE "user_id" = v_user
     FOR UPDATE;

  IF EXISTS (SELECT 1 FROM "public"."credit_ledger" WHERE "metering_key" = p_metering_key) THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'balance', v_balance);
  END IF;

  IF v_budget IS NOT NULL THEN
    SELECT COALESCE(SUM(-delta), 0) INTO v_used
      FROM "public"."credit_ledger"
     WHERE "api_key_id" = p_key_id AND "kind" = 'usage' AND "period_month" = v_month;
    IF v_used + p_cost > v_budget THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'BUDGET_EXCEEDED',
        'budget', v_budget, 'used', v_used, 'cost', p_cost);
    END IF;
  END IF;

  IF v_balance - v_frozen < p_cost THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'INSUFFICIENT_CREDITS',
      'balance', v_balance, 'cost', p_cost);
  END IF;

  UPDATE "public"."credit_wallet"
     SET "balance" = "balance" - p_cost, "updated_at" = now()
   WHERE "user_id" = v_user
   RETURNING "balance" INTO v_balance;

  INSERT INTO "public"."credit_ledger"
    ("user_id","api_key_id","delta","balance_after","metering_key","kind","ref_id",
     "period_month","source","reason","request_id","meta")
  VALUES (v_user, p_key_id, -p_cost, v_balance, p_metering_key, 'usage', p_ref,
     v_month, p_source, p_reason, p_request_id, p_meta);

  RETURN jsonb_build_object('ok', true, 'balance', v_balance, 'cost', p_cost);
END;
$function$;
CREATE OR REPLACE FUNCTION public.consume_telegram_credits(p_telegram_user_id text, p_cost numeric, p_metering_key text, p_request_id text, p_meta jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_user_id uuid;
  v_balance numeric;
  v_frozen numeric;
  v_month date := date_trunc('month', now())::date;
  v_product text := COALESCE(p_meta->>'product', 'polymarket_assessment');
  v_reason text;
BEGIN
  IF v_product NOT IN (
       'polymarket_assessment', 'kalshi', 'base_lending', 'hyperliquid_perps', 'dex_swap',
       'polymarket_source_evidence'
     )
     OR p_telegram_user_id !~ '^[0-9]{1,24}$'
     OR p_cost IS NULL OR p_cost <= 0 OR p_cost > 10000
     OR p_metering_key IS NULL OR char_length(p_metering_key) > 160
     OR p_metering_key !~ '^telegram:[0-9a-f]{32}:[0-9a-f]{64}$'
     OR p_request_id IS NULL OR char_length(p_request_id) > 100 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'INVALID_REQUEST');
  END IF;
  v_reason := CASE
    WHEN v_product = 'polymarket_source_evidence' THEN 'telegram_polymarket_source_evidence'
    WHEN v_product = 'polymarket_assessment' THEN 'telegram_polymarket_assessment'
    ELSE 'telegram_' || v_product || '_assessment'
  END;

  SELECT l.user_id INTO v_user_id
    FROM public.telegram_account_links AS l
   WHERE l.telegram_user_id = p_telegram_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ACCOUNT_NOT_LINKED');
  END IF;

  PERFORM public.ensure_credit_wallet(v_user_id);
  SELECT w.balance, w.frozen INTO v_balance, v_frozen
    FROM public.credit_wallet AS w
   WHERE w.user_id = v_user_id
     FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.credit_ledger AS ledger
     WHERE ledger.metering_key = p_metering_key
       AND ledger.user_id = v_user_id
       AND ledger.kind = 'usage'
       AND ledger.reason IN (
         v_reason,
         CASE WHEN v_product = 'polymarket_assessment'
           THEN 'telegram_polymarket_assessment_assessment'
           ELSE v_reason
         END
       )
  ) THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'balance', v_balance, 'cost', p_cost);
  END IF;
  IF v_balance - v_frozen < p_cost THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'INSUFFICIENT_CREDITS', 'balance', v_balance, 'cost', p_cost);
  END IF;

  UPDATE public.credit_wallet
     SET balance = balance - p_cost, updated_at = now()
   WHERE user_id = v_user_id
   RETURNING balance INTO v_balance;
  INSERT INTO public.credit_ledger
    (user_id, api_key_id, delta, balance_after, metering_key, kind, ref_id,
     period_month, source, reason, request_id, meta)
  VALUES
    (v_user_id, NULL, -p_cost, v_balance, p_metering_key, 'usage', p_request_id,
     v_month, 'wallet', v_reason, p_request_id, p_meta);

  RETURN jsonb_build_object('ok', true, 'balance', v_balance, 'cost', p_cost);
END;
$function$;
CREATE OR REPLACE FUNCTION public.deactivate_expired_api_keys()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  UPDATE public.api_keys
  SET is_active = false, updated_at = now()
  WHERE expires_at IS NOT NULL
    AND expires_at < now()
    AND is_active = true;
END;
$function$;
CREATE OR REPLACE FUNCTION public.downgrade_expired_subscriptions()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_count integer;
BEGIN
  WITH expired AS (
    UPDATE public.subscriptions
    SET status = 'canceled', updated_at = now()
    WHERE status = 'active' AND current_period_end < now()
    RETURNING user_id
  ),
  to_downgrade AS (
    SELECT DISTINCT e.user_id
    FROM expired e
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.subscriptions s
      WHERE s.user_id = e.user_id
        AND s.status = 'active'
        AND s.current_period_end >= now()
    )
  ),
  updated_keys AS (
    UPDATE public.api_keys k
    SET plan = 'developer',
        rate_limit = 60,
        updated_at = now()
    WHERE k.user_id IN (SELECT user_id FROM to_downgrade)
      AND k.plan IN ('developer', 'team', 'scale')
      AND k.is_active = true
    RETURNING k.id
  )
  SELECT count(*) INTO v_count FROM updated_keys;
  RETURN v_count;
END;
$function$;
CREATE OR REPLACE FUNCTION public.finish_webhook_event(p_provider text, p_event_id text, p_lease_id uuid, p_succeeded boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_updated_id uuid;
BEGIN
  UPDATE public.processed_webhook_events
     SET status = CASE WHEN p_succeeded THEN 'completed' ELSE 'failed' END,
         lease_id = NULL,
         lease_expires_at = NULL,
         updated_at = now()
   WHERE provider = p_provider
     AND event_id = p_event_id
     AND status = 'pending'
     AND lease_id = p_lease_id
  RETURNING id INTO v_updated_id;

  RETURN v_updated_id IS NOT NULL;
END;
$function$;
CREATE OR REPLACE FUNCTION public.ops_apply_issuance_change(p_halted boolean, p_reason text, p_actor text, p_actor_email text)
 RETURNS TABLE(halted boolean, reason text, changed_by text, changed_by_email text, changed_at timestamp with time zone, revision bigint)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_before public.ops_issuance_control%ROWTYPE;
  v_after public.ops_issuance_control%ROWTYPE;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
  IF p_halted IS NULL THEN
    RAISE EXCEPTION 'ops_apply_issuance_change: target state is required';
  END IF;
  IF v_reason IS NULL OR length(v_reason) < 3 THEN
    RAISE EXCEPTION 'ops_apply_issuance_change: a reason of at least 3 characters is required';
  END IF;

  SELECT * INTO v_before FROM public.ops_issuance_control WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ops_apply_issuance_change: issuance control row is missing';
  END IF;

  UPDATE public.ops_issuance_control SET
    halted = p_halted,
    reason = v_reason,
    changed_by = nullif(btrim(coalesce(p_actor, '')), ''),
    changed_by_email = nullif(btrim(coalesce(p_actor_email, '')), ''),
    changed_at = now(),
    revision = v_before.revision + 1
  WHERE id = 1
  RETURNING * INTO v_after;

  INSERT INTO public.ops_admin_actions (
    actor_id, actor_email, action, target, reason, before_state, after_state
  ) VALUES (
    v_after.changed_by,
    v_after.changed_by_email,
    CASE WHEN p_halted THEN 'issuance.halt.engage' ELSE 'issuance.halt.release' END,
    'issuance_control',
    v_reason,
    jsonb_build_object('halted', v_before.halted, 'reason', v_before.reason, 'revision', v_before.revision),
    jsonb_build_object('halted', v_after.halted, 'reason', v_after.reason, 'revision', v_after.revision)
  );

  RETURN QUERY
    SELECT v_after.halted, v_after.reason, v_after.changed_by,
           v_after.changed_by_email, v_after.changed_at, v_after.revision;
END;
$function$;
CREATE OR REPLACE FUNCTION public.precheck_credits(p_key_id uuid, p_cost numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user uuid;
  v_budget numeric;
  v_used numeric;
  v_balance numeric;
  v_month date := date_trunc('month', now())::date;
BEGIN
  SELECT "user_id", "budget_monthly" INTO v_user, v_budget
    FROM "public"."api_keys" WHERE "id" = p_key_id;
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'KEY_NOT_FOUND');
  END IF;

  IF v_budget IS NOT NULL THEN
    SELECT COALESCE(SUM(-delta), 0) INTO v_used
      FROM "public"."credit_ledger"
     WHERE "api_key_id" = p_key_id AND "kind" = 'usage' AND "period_month" = v_month;
    IF v_used + p_cost > v_budget THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'BUDGET_EXCEEDED',
        'budget', v_budget, 'used', v_used, 'cost', p_cost);
    END IF;
  END IF;

  SELECT "balance" INTO v_balance FROM "public"."credit_wallet" WHERE "user_id" = v_user;
  IF v_balance IS NULL THEN v_balance := 0; END IF;
  IF v_balance < p_cost THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'INSUFFICIENT_CREDITS',
      'balance', v_balance, 'cost', p_cost);
  END IF;

  RETURN jsonb_build_object('ok', true, 'balance', v_balance, 'cost', p_cost,
    'budget', v_budget, 'used', COALESCE(v_used, 0),
    'budget_warning', (v_budget IS NOT NULL AND (COALESCE(v_used, 0) + p_cost) >= v_budget * 0.8));
END;
$function$;
CREATE OR REPLACE FUNCTION public.record_pending_settlement(p_key_id uuid, p_cost numeric, p_metering_key text, p_ref text DEFAULT NULL::text, p_source text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_request_id text DEFAULT NULL::text, p_meta jsonb DEFAULT NULL::jsonb, p_error text DEFAULT NULL::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO "public"."credit_pending_settlements"
    ("api_key_id","cost","metering_key","ref","source","reason","request_id","meta",
     "status","attempts","last_error")
  VALUES (p_key_id, p_cost, p_metering_key, p_ref, p_source, p_reason, p_request_id, p_meta,
     'pending', 1, p_error)
  ON CONFLICT ("metering_key") DO UPDATE
    SET "attempts" = "public"."credit_pending_settlements"."attempts" + 1,
        "last_error" = EXCLUDED."last_error",
        "updated_at" = now()
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$function$;
CREATE OR REPLACE FUNCTION public.record_waived_credit(p_key_id uuid, p_metering_key text, p_ref text DEFAULT NULL::text, p_source text DEFAULT 'free'::text, p_reason text DEFAULT NULL::text, p_request_id text DEFAULT NULL::text, p_meta jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user uuid;
  v_balance numeric;
BEGIN
  SELECT "user_id" INTO v_user FROM "public"."api_keys" WHERE "id" = p_key_id;
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'KEY_NOT_FOUND');
  END IF;

  PERFORM "public"."ensure_credit_wallet"(v_user);
  SELECT "balance" INTO v_balance FROM "public"."credit_wallet" WHERE "user_id" = v_user;
  IF v_balance IS NULL THEN v_balance := 0; END IF;

  -- Idempotent on the waiver key: a retried free outcome writes one row.
  IF EXISTS (SELECT 1 FROM "public"."credit_ledger" WHERE "metering_key" = p_metering_key) THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'balance', v_balance);
  END IF;

  INSERT INTO "public"."credit_ledger"
    ("user_id","api_key_id","delta","balance_after","metering_key","kind","ref_id",
     "period_month","source","reason","request_id","meta")
  VALUES (v_user, p_key_id, 0, v_balance, p_metering_key, 'waiver', p_ref,
     date_trunc('month', now())::date, COALESCE(p_source, 'free'), p_reason,
     p_request_id, p_meta);

  RETURN jsonb_build_object('ok', true, 'balance', v_balance, 'waived', true);
END;
$function$;
CREATE OR REPLACE FUNCTION public.reserve_position_lifecycle_guard_slot(p_lifecycle_id uuid)
 RETURNS TABLE(outcome text, guard_used integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_lifecycle public.position_lifecycles%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_guard_used integer;
BEGIN
  SELECT * INTO v_lifecycle
  FROM public.position_lifecycles
  WHERE id = p_lifecycle_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::integer;
    RETURN;
  END IF;
  IF v_lifecycle.status <> 'active' THEN
    RETURN QUERY SELECT 'LIFECYCLE_CLOSED'::text, NULL::integer;
    RETURN;
  END IF;
  IF v_lifecycle.expires_at <= v_now THEN
    RETURN QUERY SELECT 'LIFECYCLE_EXPIRED'::text, NULL::integer;
    RETURN;
  END IF;
  IF v_lifecycle.guard_used >= v_lifecycle.guard_budget THEN
    RETURN QUERY SELECT 'GUARD_BUDGET_REACHED'::text, NULL::integer;
    RETURN;
  END IF;

  UPDATE public.position_lifecycles
  SET guard_used = guard_used + 1
  WHERE id = p_lifecycle_id
  RETURNING public.position_lifecycles.guard_used INTO v_guard_used;

  RETURN QUERY SELECT 'RESERVED'::text, v_guard_used;
END;
$function$;
CREATE OR REPLACE FUNCTION public.reserve_position_monitor_poll(p_monitor_id uuid)
 RETURNS TABLE(outcome text, poll_count integer, retry_after_seconds integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_monitor public.oracle_watch_windows%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_poll_count integer;
  v_retry_after integer;
BEGIN
  SELECT * INTO v_monitor
  FROM public.oracle_watch_windows
  WHERE id = p_monitor_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.status <> 'active' THEN
    RETURN QUERY SELECT 'WINDOW_CLOSED'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.expires_at <= v_now THEN
    RETURN QUERY SELECT 'WINDOW_EXPIRED'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.poll_count >= v_monitor.poll_cap THEN
    RETURN QUERY SELECT 'POLL_CAP_REACHED'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.last_poll_at IS NOT NULL
     AND v_monitor.last_poll_at + make_interval(secs => v_monitor.min_poll_interval_seconds) > v_now THEN
    v_retry_after := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (
        v_monitor.last_poll_at
        + make_interval(secs => v_monitor.min_poll_interval_seconds)
        - v_now
      )))::integer
    );
    RETURN QUERY SELECT 'POLL_TOO_SOON'::text, NULL::integer, v_retry_after;
    RETURN;
  END IF;

  UPDATE public.oracle_watch_windows
  SET poll_count = poll_count + 1,
      last_poll_at = v_now
  WHERE id = p_monitor_id
  RETURNING public.oracle_watch_windows.poll_count INTO v_poll_count;

  RETURN QUERY SELECT 'RESERVED'::text, v_poll_count, NULL::integer;
END;
$function$;
CREATE OR REPLACE FUNCTION public.settle_pending_credits(p_limit integer DEFAULT 50)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  v_result jsonb;
  v_settled integer := 0;
  v_abandoned integer := 0;
  v_pending integer := 0;
BEGIN
  FOR r IN
    SELECT * FROM "public"."credit_pending_settlements"
     WHERE "status" = 'pending'
     ORDER BY "id"
     LIMIT GREATEST(p_limit, 1)
     FOR UPDATE SKIP LOCKED
  LOOP
    SELECT "public"."consume_credits"(
      r."api_key_id", r."cost", r."metering_key", r."ref",
      r."source", r."reason", r."request_id", r."meta"
    ) INTO v_result;

    IF v_result ? 'ok' AND (v_result->>'ok')::boolean THEN
      UPDATE "public"."credit_pending_settlements"
         SET "status" = 'settled', "last_error" = NULL, "updated_at" = now()
       WHERE "id" = r."id";
      v_settled := v_settled + 1;
    ELSIF v_result->>'reason' IN ('INSUFFICIENT_CREDITS','KEY_NOT_FOUND','BUDGET_EXCEEDED') THEN
      UPDATE "public"."credit_pending_settlements"
         SET "status" = 'abandoned', "last_error" = v_result->>'reason', "updated_at" = now()
       WHERE "id" = r."id";
      v_abandoned := v_abandoned + 1;
    ELSE
      UPDATE "public"."credit_pending_settlements"
         SET "attempts" = "attempts" + 1,
             "last_error" = COALESCE(v_result->>'reason', 'unconfirmed'),
             "updated_at" = now()
       WHERE "id" = r."id";
      v_pending := v_pending + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('settled', v_settled, 'abandoned', v_abandoned, 'pending', v_pending);
END;
$function$;

-- Row-level security policies
CREATE POLICY "credit_ledger_own" ON public."credit_ledger" AS PERMISSIVE FOR SELECT TO public
  USING ((( SELECT auth.uid() AS uid) = user_id));
CREATE POLICY "credit_purchases_own_read" ON public."credit_purchases" AS PERMISSIVE FOR SELECT TO "authenticated"
  USING ((( SELECT auth.uid() AS uid) = user_id));
CREATE POLICY "credit_wallet_own" ON public."credit_wallet" AS PERMISSIVE FOR SELECT TO public
  USING ((( SELECT auth.uid() AS uid) = user_id));
CREATE POLICY "users_view_own_execution_receipts" ON public."execution_receipts" AS PERMISSIVE FOR SELECT TO "authenticated"
  USING (insight_private.owns_api_key(api_key_id));
CREATE POLICY "users_view_own_oracle_watch_checks" ON public."oracle_watch_checks" AS PERMISSIVE FOR SELECT TO "authenticated"
  USING (insight_private.owns_api_key(api_key_id));
CREATE POLICY "users_view_own_oracle_watch_windows" ON public."oracle_watch_windows" AS PERMISSIVE FOR SELECT TO public
  USING (((api_key_id IS NOT NULL) AND (api_key_id IN ( SELECT api_keys.id
   FROM api_keys
  WHERE (api_keys.user_id = ( SELECT auth.uid() AS uid))))));
CREATE POLICY "users_view_own_position_lifecycles" ON public."position_lifecycles" AS PERMISSIVE FOR SELECT TO public
  USING (((api_key_id IS NOT NULL) AND (api_key_id IN ( SELECT api_keys.id
   FROM api_keys
  WHERE (api_keys.user_id = ( SELECT auth.uid() AS uid))))));
CREATE POLICY "users_view_own_pre_trade_checks" ON public."pre_trade_checks" AS PERMISSIVE FOR SELECT TO "authenticated"
  USING (insight_private.owns_api_key(api_key_id));
CREATE POLICY "subscriptions_select_own" ON public."subscriptions" AS PERMISSIVE FOR SELECT TO public
  USING ((( SELECT auth.uid() AS uid) = user_id));
CREATE POLICY "Users can insert own profile" ON public."user_profiles" AS PERMISSIVE FOR INSERT TO "authenticated"
  WITH CHECK ((( SELECT auth.uid() AS uid) = id));
CREATE POLICY "Users can update own profile" ON public."user_profiles" AS PERMISSIVE FOR UPDATE TO "authenticated"
  USING ((( SELECT auth.uid() AS uid) = id));
CREATE POLICY "Users can view own profile" ON public."user_profiles" AS PERMISSIVE FOR SELECT TO "authenticated"
  USING ((( SELECT auth.uid() AS uid) = id));

-- RLS settings
ALTER TABLE public."api_key_usage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."api_keys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."credit_ledger" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."credit_pending_settlements" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."credit_purchases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."credit_wallet" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."execution_receipts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ops_admin_actions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ops_issuance_control" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."oracle_watch_checks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."oracle_watch_windows" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."position_lifecycles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."pre_trade_checks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."pre_trade_workflow_reviews" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."processed_webhook_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."subscriptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."telegram_account_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."telegram_link_challenges" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."trade_journeys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."user_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."x402_settlements" ENABLE ROW LEVEL SECURITY;

-- Update triggers
CREATE TRIGGER update_api_keys_updated_at BEFORE UPDATE ON public."api_keys" FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER enforce_product_lifecycle_cap BEFORE INSERT ON public."position_lifecycles" FOR EACH ROW EXECUTE FUNCTION public.enforce_product_lifecycle_cap();
CREATE TRIGGER trigger_processed_webhook_events_updated_at BEFORE UPDATE ON public."processed_webhook_events" FOR EACH ROW EXECUTE FUNCTION public.handle_processed_webhook_events_updated_at();
CREATE TRIGGER trigger_subscriptions_updated_at BEFORE UPDATE ON public."subscriptions" FOR EACH ROW EXECUTE FUNCTION public.handle_subscriptions_updated_at();
CREATE TRIGGER update_user_profiles_updated_at BEFORE UPDATE ON public."user_profiles" FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Exact grants captured from the source project
REVOKE ALL PRIVILEGES ON TABLE public."api_key_usage" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."api_keys" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."credit_ledger" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."credit_pending_settlements" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."credit_purchases" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."credit_wallet" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."execution_receipts" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."ops_admin_actions" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."ops_issuance_control" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."oracle_watch_checks" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."oracle_watch_windows" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."position_lifecycles" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."pre_trade_checks" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."pre_trade_workflow_reviews" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."processed_webhook_events" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."subscriptions" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."telegram_account_links" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."telegram_link_challenges" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."trade_journeys" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."user_profiles" FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL PRIVILEGES ON TABLE public."x402_settlements" FROM PUBLIC, anon, authenticated, service_role;
GRANT ALL PRIVILEGES ON TABLE public."api_key_usage" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."api_keys" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."credit_ledger" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."credit_pending_settlements" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."credit_purchases" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."credit_wallet" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."execution_receipts" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."ops_admin_actions" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."ops_issuance_control" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."oracle_watch_checks" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."oracle_watch_windows" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."position_lifecycles" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."pre_trade_checks" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."processed_webhook_events" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."subscriptions" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."telegram_account_links" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."telegram_link_challenges" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."trade_journeys" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."user_profiles" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."x402_settlements" TO service_role;
GRANT INSERT, SELECT ON TABLE public."pre_trade_workflow_reviews" TO service_role;
GRANT ALL PRIVILEGES ON TABLE public."credit_ledger", public."credit_wallet" TO anon, authenticated;
GRANT INSERT, SELECT, UPDATE, DELETE ON TABLE public."subscriptions", public."user_profiles" TO anon, authenticated;
GRANT SELECT ON TABLE public."credit_purchases", public."execution_receipts", public."oracle_watch_checks", public."pre_trade_checks" TO authenticated;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."add_monthly_credits"() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."add_monthly_credits"() TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."claim_telegram_account_link"(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."claim_telegram_account_link"(text, uuid) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."claim_webhook_event"(text, text, text, jsonb, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."claim_webhook_event"(text, text, text, jsonb, integer) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."consume_credits"(uuid, numeric, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."consume_credits"(uuid, numeric, text, text, text, text, text, jsonb) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."consume_telegram_credits"(text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."consume_telegram_credits"(text, numeric, text, text, jsonb) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."deactivate_expired_api_keys"() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."deactivate_expired_api_keys"() TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."downgrade_expired_subscriptions"() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."downgrade_expired_subscriptions"() TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."ensure_credit_wallet"(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."ensure_credit_wallet"(uuid) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."finish_webhook_event"(text, text, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."finish_webhook_event"(text, text, uuid, boolean) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."ops_apply_issuance_change"(boolean, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."ops_apply_issuance_change"(boolean, text, text, text) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."precheck_credits"(uuid, numeric) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."precheck_credits"(uuid, numeric) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."record_pending_settlement"(uuid, numeric, text, text, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."record_pending_settlement"(uuid, numeric, text, text, text, text, text, jsonb, text) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."record_waived_credit"(uuid, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."record_waived_credit"(uuid, text, text, text, text, text, jsonb) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."reserve_position_lifecycle_guard_slot"(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."reserve_position_lifecycle_guard_slot"(uuid) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."reserve_position_monitor_poll"(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."reserve_position_monitor_poll"(uuid) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."settle_pending_credits"(integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."settle_pending_credits"(integer) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION public."top_up_credits"(uuid, numeric, text, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public."top_up_credits"(uuid, numeric, text, text, text, text, text, text, jsonb) TO service_role;
REVOKE ALL PRIVILEGES ON FUNCTION "insight_private"."owns_api_key"(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION "insight_private"."owns_api_key"(uuid) TO authenticated;
