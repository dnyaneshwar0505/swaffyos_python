import type {
  BusinessType,
  CompanyRole,
  MembershipStatus,
} from "@/lib/permissions/roles";

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type LeadCustomerType =
  | "homeowner"
  | "housing_society"
  | "business"
  | "industrial"
  | "institution"
  | "other";

export type LeadRequirementType = "residential" | "commercial";

export type LeadSource =
  | "website"
  | "referral"
  | "walk_in"
  | "phone_inquiry"
  | "social_media"
  | "partner"
  | "advertisement"
  | "manual"
  | "other";

export type LeadStatus =
  | "new"
  | "contacted"
  | "qualified"
  | "survey_scheduled"
  | "survey_completed"
  | "quoted"
  | "won"
  | "lost";

export type RoofOwnership = "owned" | "rented" | "shared";

export type LeadActivityType =
  | "lead_created"
  | "status_changed"
  | "note_added"
  | "follow_up_scheduled"
  | "assigned"
  | "survey_scheduled"
  | "survey_updated"
  | "survey_completed"
  | "lead_updated"
  | "quotation_created"
  | "quotation_updated"
  | "quotation_submitted"
  | "quotation_approved"
  | "quotation_sent"
  | "quotation_accepted"
  | "quotation_rejected"
  | "quotation_expired"
  | "quotation_revised"
  | "quotation_converted"
  | "quotation_pdf_generated"
  | "quotation_share_created"
  | "quotation_share_revoked"
  | "quotation_viewed_by_customer"
  | "quotation_change_requested"
  | "project_created"
  | "project_updated"
  | "project_assigned"
  | "project_stage_updated"
  | "project_completed";

export type ProjectStatus = "active" | "on_hold" | "completed" | "cancelled";

export type ProjectStageStatus =
  | "pending"
  | "in_progress"
  | "blocked"
  | "delayed"
  | "completed"
  | "skipped";

export type ProjectAssignmentRole =
  | "project_manager"
  | "site_engineer"
  | "coordinator"
  | "technician"
  | "observer";

export type QuotationCustomerResponseType =
  | "accepted"
  | "rejected"
  | "change_requested";

export type WarehouseType = "main" | "site" | "transit";

export type InventoryMovementType =
  | "opening_stock"
  | "grn_receipt"
  | "project_issue"
  | "project_return_good"
  | "project_return_damaged"
  | "supplier_return_usable"
  | "supplier_return_damaged"
  | "warehouse_transfer_out"
  | "warehouse_transfer_in"
  | "stock_adjustment_in"
  | "stock_adjustment_out"
  | "damage_mark"
  | "damage_recovery"
  | "damage_writeoff";

export type InventorySerialStatus =
  | "available"
  | "reserved"
  | "damaged"
  | "issued"
  | "supplier_returned"
  | "written_off"
  | "adjusted_out";

export type InventoryActionName =
  | "set_reorder_level"
  | "opening_stock"
  | "stock_adjustment_in"
  | "stock_adjustment_out";

export type QuotationShareEventType = "viewed" | "pdf_downloaded";

export type SiteSurveyStatus =
  | "scheduled"
  | "in_progress"
  | "completed"
  | "approved"
  | "cancelled";

export type RoofType =
  | "rcc_flat"
  | "tin_shed"
  | "sloped_tile"
  | "ground_mount"
  | "carport"
  | "other";

export type ShadingAssessment = "none" | "partial" | "heavy" | "unknown";

export type ElectricityConnectionType =
  | "single_phase"
  | "three_phase"
  | "lt_commercial"
  | "ht_industrial"
  | "off_grid"
  | "unknown";

export type SurveyAttachmentKind =
  | "site_photo"
  | "electricity_bill"
  | "roof_layout"
  | "document"
  | "other";

export type ProductCategory =
  | "solar_panel"
  | "on_grid_inverter"
  | "hybrid_inverter"
  | "off_grid_inverter"
  | "battery"
  | "mounting_structure"
  | "dc_cable"
  | "ac_cable"
  | "dcdb"
  | "acdb"
  | "earthing"
  | "lightning_protection"
  | "solar_accessory"
  | "installation_material";

export type ProductType =
  | "equipment"
  | "electrical_component"
  | "accessory"
  | "consumable"
  | "service_package";

export type ProductUnitOfMeasure =
  | "piece"
  | "panel"
  | "unit"
  | "set"
  | "meter"
  | "coil"
  | "kit"
  | "watt"
  | "kw"
  | "lot";

export type ProductSegmentCompatibility = "residential" | "commercial" | "both";

export type QuotationSegment = "residential" | "commercial";

export type QuotationStatus =
  | "draft"
  | "in_review"
  | "approved"
  | "sent"
  | "accepted"
  | "rejected"
  | "expired"
  | "converted";

export type QuotationTaxMode = "intra_state_cgst_sgst" | "inter_state_igst";

export type QuotationLineItemSource = "product" | "custom";

export type QuotationChargeCategory =
  | "installation"
  | "transportation"
  | "civil_work"
  | "electrical_work"
  | "additional_materials"
  | "commissioning"
  | "net_metering"
  | "other";

export interface Database {
  public: {
    Tables: {
      companies: {
        Row: {
          id: string;
          name: string;
          slug: string;
          business_type: BusinessType;
          logo_url: string | null;
          primary_color: string | null;
          owner_user_id: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          slug: string;
          business_type: BusinessType;
          logo_url?: string | null;
          primary_color?: string | null;
          owner_user_id: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          slug?: string;
          business_type?: BusinessType;
          logo_url?: string | null;
          primary_color?: string | null;
          owner_user_id?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      profiles: {
        Row: {
          id: string;
          full_name: string | null;
          email: string | null;
          avatar_url: string | null;
          phone: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          full_name?: string | null;
          email?: string | null;
          avatar_url?: string | null;
          phone?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          full_name?: string | null;
          email?: string | null;
          avatar_url?: string | null;
          phone?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      company_memberships: {
        Row: {
          id: string;
          company_id: string;
          user_id: string;
          role: CompanyRole;
          status: MembershipStatus;
          joined_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          user_id: string;
          role: CompanyRole;
          status?: MembershipStatus;
          joined_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          user_id?: string;
          role?: CompanyRole;
          status?: MembershipStatus;
          joined_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "company_memberships_company_id_fkey";
            columns: ["company_id"];
            isOneToOne: false;
            referencedRelation: "companies";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "company_memberships_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      company_settings: {
        Row: {
          id: string;
          company_id: string;
          currency_code: string;
          timezone: string;
          business_config: Json;
          quotation_defaults: Json;
          notification_preferences: Json;
          calculator_defaults: Json | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          currency_code?: string;
          timezone?: string;
          business_config?: Json;
          quotation_defaults?: Json;
          notification_preferences?: Json;
          calculator_defaults?: Json | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          currency_code?: string;
          timezone?: string;
          business_config?: Json;
          quotation_defaults?: Json;
          notification_preferences?: Json;
          calculator_defaults?: Json | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "company_settings_company_id_fkey";
            columns: ["company_id"];
            isOneToOne: true;
            referencedRelation: "companies";
            referencedColumns: ["id"];
          },
        ];
      };
      leads: {
        Row: {
          id: string;
          company_id: string;
          customer_name: string;
          phone: string;
          email: string | null;
          city: string | null;
          state: string | null;
          address: string | null;
          customer_type: LeadCustomerType;
          requirement_type: LeadRequirementType;
          monthly_bill_inr: number | null;
          monthly_consumption_kwh: number | null;
          expected_capacity_kw: number | null;
          commercial_business_name: string | null;
          gst_number: string | null;
          roof_ownership: RoofOwnership | null;
          lead_source: LeadSource;
          status: LeadStatus;
          assigned_to: string | null;
          created_by: string;
          follow_up_at: string | null;
          notes: string | null;
          lost_reason: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          customer_name: string;
          phone: string;
          email?: string | null;
          city?: string | null;
          state?: string | null;
          address?: string | null;
          customer_type?: LeadCustomerType;
          requirement_type?: LeadRequirementType;
          monthly_bill_inr?: number | null;
          monthly_consumption_kwh?: number | null;
          expected_capacity_kw?: number | null;
          commercial_business_name?: string | null;
          gst_number?: string | null;
          roof_ownership?: RoofOwnership | null;
          lead_source?: LeadSource;
          status?: LeadStatus;
          assigned_to?: string | null;
          created_by: string;
          follow_up_at?: string | null;
          notes?: string | null;
          lost_reason?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          customer_name?: string;
          phone?: string;
          email?: string | null;
          city?: string | null;
          state?: string | null;
          address?: string | null;
          customer_type?: LeadCustomerType;
          requirement_type?: LeadRequirementType;
          monthly_bill_inr?: number | null;
          monthly_consumption_kwh?: number | null;
          expected_capacity_kw?: number | null;
          commercial_business_name?: string | null;
          gst_number?: string | null;
          roof_ownership?: RoofOwnership | null;
          lead_source?: LeadSource;
          status?: LeadStatus;
          assigned_to?: string | null;
          created_by?: string;
          follow_up_at?: string | null;
          notes?: string | null;
          lost_reason?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "leads_company_id_fkey";
            columns: ["company_id"];
            isOneToOne: false;
            referencedRelation: "companies";
            referencedColumns: ["id"];
          },
        ];
      };
      lead_activities: {
        Row: {
          id: string;
          company_id: string;
          lead_id: string;
          actor_user_id: string | null;
          activity_type: LeadActivityType;
          summary: string;
          details: string | null;
          metadata: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          lead_id: string;
          actor_user_id?: string | null;
          activity_type: LeadActivityType;
          summary: string;
          details?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          lead_id?: string;
          actor_user_id?: string | null;
          activity_type?: LeadActivityType;
          summary?: string;
          details?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "lead_activities_company_lead_fkey";
            columns: ["company_id", "lead_id"];
            isOneToOne: false;
            referencedRelation: "leads";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      site_surveys: {
        Row: {
          id: string;
          company_id: string;
          lead_id: string;
          status: SiteSurveyStatus;
          scheduled_for: string | null;
          completed_at: string | null;
          surveyor_user_id: string | null;
          created_by: string;
          site_address: string;
          roof_type: RoofType | null;
          available_roof_area_sqft: number | null;
          shading_assessment: ShadingAssessment | null;
          electricity_connection_type: ElectricityConnectionType | null;
          discom_name: string | null;
          sanctioned_load_kw: number | null;
          recommended_capacity_kw: number | null;
          survey_notes: string | null;
          completion_checklist: Json;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          lead_id: string;
          status?: SiteSurveyStatus;
          scheduled_for?: string | null;
          completed_at?: string | null;
          surveyor_user_id?: string | null;
          created_by: string;
          site_address: string;
          roof_type?: RoofType | null;
          available_roof_area_sqft?: number | null;
          shading_assessment?: ShadingAssessment | null;
          electricity_connection_type?: ElectricityConnectionType | null;
          discom_name?: string | null;
          sanctioned_load_kw?: number | null;
          recommended_capacity_kw?: number | null;
          survey_notes?: string | null;
          completion_checklist?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          lead_id?: string;
          status?: SiteSurveyStatus;
          scheduled_for?: string | null;
          completed_at?: string | null;
          surveyor_user_id?: string | null;
          created_by?: string;
          site_address?: string;
          roof_type?: RoofType | null;
          available_roof_area_sqft?: number | null;
          shading_assessment?: ShadingAssessment | null;
          electricity_connection_type?: ElectricityConnectionType | null;
          discom_name?: string | null;
          sanctioned_load_kw?: number | null;
          recommended_capacity_kw?: number | null;
          survey_notes?: string | null;
          completion_checklist?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "site_surveys_company_lead_fkey";
            columns: ["company_id", "lead_id"];
            isOneToOne: false;
            referencedRelation: "leads";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      site_survey_attachments: {
        Row: {
          id: string;
          company_id: string;
          survey_id: string;
          lead_id: string;
          attachment_kind: SurveyAttachmentKind;
          title: string;
          file_url: string;
          notes: string | null;
          uploaded_by: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          survey_id: string;
          lead_id: string;
          attachment_kind?: SurveyAttachmentKind;
          title: string;
          file_url: string;
          notes?: string | null;
          uploaded_by: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          survey_id?: string;
          lead_id?: string;
          attachment_kind?: SurveyAttachmentKind;
          title?: string;
          file_url?: string;
          notes?: string | null;
          uploaded_by?: string;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "site_survey_attachments_company_survey_fkey";
            columns: ["company_id", "survey_id"];
            isOneToOne: false;
            referencedRelation: "site_surveys";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      solar_calculations: {
        Row: {
          id: string;
          company_id: string;
          lead_id: string | null;
          survey_id: string | null;
          segment: "residential" | "commercial";
          title: string | null;
          inputs: Json;
          assumptions: Json;
          outputs: Json;
          created_by: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          lead_id?: string | null;
          survey_id?: string | null;
          segment: "residential" | "commercial";
          title?: string | null;
          inputs: Json;
          assumptions: Json;
          outputs: Json;
          created_by: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          lead_id?: string | null;
          survey_id?: string | null;
          segment?: "residential" | "commercial";
          title?: string | null;
          inputs?: Json;
          assumptions?: Json;
          outputs?: Json;
          created_by?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "solar_calculations_company_lead_fkey";
            columns: ["company_id", "lead_id"];
            isOneToOne: false;
            referencedRelation: "leads";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "solar_calculations_company_survey_fkey";
            columns: ["company_id", "survey_id"];
            isOneToOne: false;
            referencedRelation: "site_surveys";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      shared_products: {
        Row: {
          id: string;
          catalog_code: string;
          name: string;
          category: ProductCategory;
          product_type: ProductType;
          brand: string | null;
          model_number: string | null;
          description: string | null;
          unit_of_measure: ProductUnitOfMeasure;
          segment_compatibility: ProductSegmentCompatibility;
          image_url: string | null;
          specifications: Json;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          catalog_code: string;
          name: string;
          category: ProductCategory;
          product_type?: ProductType;
          brand?: string | null;
          model_number?: string | null;
          description?: string | null;
          unit_of_measure?: ProductUnitOfMeasure;
          segment_compatibility?: ProductSegmentCompatibility;
          image_url?: string | null;
          specifications?: Json;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          catalog_code?: string;
          name?: string;
          category?: ProductCategory;
          product_type?: ProductType;
          brand?: string | null;
          model_number?: string | null;
          description?: string | null;
          unit_of_measure?: ProductUnitOfMeasure;
          segment_compatibility?: ProductSegmentCompatibility;
          image_url?: string | null;
          specifications?: Json;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      suppliers: {
        Row: {
          id: string;
          company_id: string;
          supplier_name: string;
          contact_person: string | null;
          phone: string | null;
          email: string | null;
          address: string | null;
          gstin: string | null;
          notes: string | null;
          is_archived: boolean;
          created_by: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          supplier_name: string;
          contact_person?: string | null;
          phone?: string | null;
          email?: string | null;
          address?: string | null;
          gstin?: string | null;
          notes?: string | null;
          is_archived?: boolean;
          created_by: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          supplier_name?: string;
          contact_person?: string | null;
          phone?: string | null;
          email?: string | null;
          address?: string | null;
          gstin?: string | null;
          notes?: string | null;
          is_archived?: boolean;
          created_by?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      company_products: {
        Row: {
          id: string;
          company_id: string;
          shared_product_id: string | null;
          preferred_supplier_id: string | null;
          name: string;
          sku: string | null;
          category: ProductCategory;
          product_type: ProductType;
          brand: string | null;
          model_number: string | null;
          description: string | null;
          unit_of_measure: ProductUnitOfMeasure;
          segment_compatibility: ProductSegmentCompatibility;
          image_url: string | null;
          specifications: Json;
          is_available: boolean;
          is_archived: boolean;
          is_serial_tracked: boolean;
          currency_code: string;
          selling_price_inr: number;
          gst_rate_pct: number;
          default_discount_pct: number;
          min_selling_price_inr: number | null;
          price_updated_at: string | null;
          created_by: string;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          shared_product_id?: string | null;
          preferred_supplier_id?: string | null;
          name: string;
          sku?: string | null;
          category: ProductCategory;
          product_type?: ProductType;
          brand?: string | null;
          model_number?: string | null;
          description?: string | null;
          unit_of_measure?: ProductUnitOfMeasure;
          segment_compatibility?: ProductSegmentCompatibility;
          image_url?: string | null;
          specifications?: Json;
          is_available?: boolean;
          is_archived?: boolean;
          is_serial_tracked?: boolean;
          currency_code?: string;
          selling_price_inr?: number;
          gst_rate_pct?: number;
          default_discount_pct?: number;
          min_selling_price_inr?: number | null;
          price_updated_at?: string | null;
          created_by: string;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          company_id?: string;
          shared_product_id?: string | null;
          preferred_supplier_id?: string | null;
          name?: string;
          sku?: string | null;
          category?: ProductCategory;
          product_type?: ProductType;
          brand?: string | null;
          model_number?: string | null;
          description?: string | null;
          unit_of_measure?: ProductUnitOfMeasure;
          segment_compatibility?: ProductSegmentCompatibility;
          image_url?: string | null;
          specifications?: Json;
          is_available?: boolean;
          is_archived?: boolean;
          is_serial_tracked?: boolean;
          currency_code?: string;
          selling_price_inr?: number;
          gst_rate_pct?: number;
          default_discount_pct?: number;
          min_selling_price_inr?: number | null;
          price_updated_at?: string | null;
          created_by?: string;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "company_products_company_supplier_fkey";
            columns: ["company_id", "preferred_supplier_id"];
            isOneToOne: false;
            referencedRelation: "suppliers";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      company_product_costs: {
        Row: {
          company_product_id: string;
          company_id: string;
          purchase_cost_inr: number;
          internal_pricing_notes: string | null;
          last_cost_updated_at: string | null;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_product_id: string;
          company_id: string;
          purchase_cost_inr?: number;
          internal_pricing_notes?: string | null;
          last_cost_updated_at?: string | null;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          company_product_id?: string;
          company_id?: string;
          purchase_cost_inr?: number;
          internal_pricing_notes?: string | null;
          last_cost_updated_at?: string | null;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "company_product_costs_product_fkey";
            columns: ["company_id", "company_product_id"];
            isOneToOne: true;
            referencedRelation: "company_products";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      company_business_profiles: {
        Row: {
          company_id: string;
          legal_name: string | null;
          gstin: string | null;
          registered_address: string | null;
          city: string | null;
          state: string | null;
          pin_code: string | null;
          contact_email: string | null;
          contact_phone: string | null;
          signatory_name: string | null;
          signatory_designation: string | null;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          legal_name?: string | null;
          gstin?: string | null;
          registered_address?: string | null;
          city?: string | null;
          state?: string | null;
          pin_code?: string | null;
          contact_email?: string | null;
          contact_phone?: string | null;
          signatory_name?: string | null;
          signatory_designation?: string | null;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          company_id?: string;
          legal_name?: string | null;
          gstin?: string | null;
          registered_address?: string | null;
          city?: string | null;
          state?: string | null;
          pin_code?: string | null;
          contact_email?: string | null;
          contact_phone?: string | null;
          signatory_name?: string | null;
          signatory_designation?: string | null;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      company_financial_profiles: {
        Row: {
          company_id: string;
          pan: string | null;
          bank_account_holder_name: string | null;
          bank_name: string | null;
          bank_account_number: string | null;
          bank_ifsc_code: string | null;
          bank_branch: string | null;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          pan?: string | null;
          bank_account_holder_name?: string | null;
          bank_name?: string | null;
          bank_account_number?: string | null;
          bank_ifsc_code?: string | null;
          bank_branch?: string | null;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          company_id?: string;
          pan?: string | null;
          bank_account_holder_name?: string | null;
          bank_name?: string | null;
          bank_account_number?: string | null;
          bank_ifsc_code?: string | null;
          bank_branch?: string | null;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      company_quotation_counters: {
        Row: {
          company_id: string;
          last_sequence: number;
          last_prefix: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          last_sequence?: number;
          last_prefix?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          company_id?: string;
          last_sequence?: number;
          last_prefix?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      quotations: {
        Row: {
          id: string;
          company_id: string;
          quotation_group_id: string;
          parent_quotation_id: string | null;
          base_quotation_number: string;
          quotation_number: string;
          revision_number: number;
          is_latest_revision: boolean;
          lead_id: string | null;
          site_survey_id: string | null;
          solar_calculation_id: string | null;
          segment: QuotationSegment;
          title: string;
          status: QuotationStatus;
          assigned_to: string | null;
          customer_name: string;
          customer_contact_person: string | null;
          customer_email: string | null;
          customer_phone: string | null;
          customer_address: string | null;
          customer_city: string | null;
          customer_state: string | null;
          customer_gstin: string | null;
          customer_snapshot: Json;
          company_legal_name: string;
          company_gstin: string | null;
          company_registered_address: string | null;
          company_contact_email: string | null;
          company_contact_phone: string | null;
          company_logo_url: string | null;
          company_primary_color: string | null;
          company_signatory_name: string | null;
          company_signatory_designation: string | null;
          company_snapshot: Json;
          system_capacity_kw: number | null;
          panel_summary: string | null;
          inverter_summary: string | null;
          estimated_monthly_generation_kwh: number | null;
          estimated_annual_generation_kwh: number | null;
          technical_assumptions_snapshot: Json;
          calculator_snapshot: Json;
          site_survey_snapshot: Json;
          currency_code: string;
          tax_mode: QuotationTaxMode;
          subtotal_inr: number;
          discount_inr: number;
          taxable_amount_inr: number;
          cgst_inr: number;
          sgst_inr: number;
          igst_inr: number;
          total_tax_inr: number;
          grand_total_inr: number;
          advance_amount_inr: number;
          balance_amount_inr: number;
          indicative_subsidy_inr: number;
          subsidy_snapshot: Json;
          payment_milestones_snapshot: Json;
          customer_notes: string | null;
          terms_and_conditions: string | null;
          footer_text: string | null;
          internal_review_notes: string | null;
          issue_date: string | null;
          valid_until: string | null;
          submitted_for_review_at: string | null;
          submitted_for_review_by: string | null;
          approved_at: string | null;
          approved_by: string | null;
          sent_at: string | null;
          sent_by: string | null;
          customer_responded_at: string | null;
          accepted_at: string | null;
          accepted_by: string | null;
          rejected_at: string | null;
          rejected_by: string | null;
          rejection_reason: string | null;
          expired_at: string | null;
          converted_at: string | null;
          converted_by: string | null;
          converted_project_id: string | null;
          created_by: string;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          quotation_group_id?: string;
          base_quotation_number?: string;
          quotation_number?: string;
          lead_id?: string | null;
          site_survey_id?: string | null;
          solar_calculation_id?: string | null;
          segment: QuotationSegment;
          title: string;
          status?: QuotationStatus;
          assigned_to?: string | null;
          customer_name: string;
          customer_contact_person?: string | null;
          customer_email?: string | null;
          customer_phone?: string | null;
          customer_address?: string | null;
          customer_city?: string | null;
          customer_state?: string | null;
          customer_gstin?: string | null;
          customer_snapshot?: Json;
          company_legal_name: string;
          company_gstin?: string | null;
          company_registered_address?: string | null;
          company_contact_email?: string | null;
          company_contact_phone?: string | null;
          company_logo_url?: string | null;
          company_primary_color?: string | null;
          company_signatory_name?: string | null;
          company_signatory_designation?: string | null;
          company_snapshot?: Json;
          system_capacity_kw?: number | null;
          panel_summary?: string | null;
          inverter_summary?: string | null;
          estimated_monthly_generation_kwh?: number | null;
          estimated_annual_generation_kwh?: number | null;
          technical_assumptions_snapshot?: Json;
          calculator_snapshot?: Json;
          site_survey_snapshot?: Json;
          currency_code?: string;
          tax_mode?: QuotationTaxMode;
          subtotal_inr?: number;
          discount_inr?: number;
          taxable_amount_inr?: number;
          cgst_inr?: number;
          sgst_inr?: number;
          igst_inr?: number;
          total_tax_inr?: number;
          grand_total_inr?: number;
          advance_amount_inr?: number;
          balance_amount_inr?: number;
          indicative_subsidy_inr?: number;
          subsidy_snapshot?: Json;
          payment_milestones_snapshot?: Json;
          customer_notes?: string | null;
          terms_and_conditions?: string | null;
          footer_text?: string | null;
          internal_review_notes?: string | null;
          issue_date?: string | null;
          valid_until?: string | null;
          created_by: string;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          lead_id?: string | null;
          site_survey_id?: string | null;
          solar_calculation_id?: string | null;
          segment?: QuotationSegment;
          title?: string;
          status?: QuotationStatus;
          assigned_to?: string | null;
          customer_name?: string;
          customer_contact_person?: string | null;
          customer_email?: string | null;
          customer_phone?: string | null;
          customer_address?: string | null;
          customer_city?: string | null;
          customer_state?: string | null;
          customer_gstin?: string | null;
          customer_snapshot?: Json;
          company_legal_name?: string;
          company_gstin?: string | null;
          company_registered_address?: string | null;
          company_contact_email?: string | null;
          company_contact_phone?: string | null;
          company_logo_url?: string | null;
          company_primary_color?: string | null;
          company_signatory_name?: string | null;
          company_signatory_designation?: string | null;
          company_snapshot?: Json;
          system_capacity_kw?: number | null;
          panel_summary?: string | null;
          inverter_summary?: string | null;
          estimated_monthly_generation_kwh?: number | null;
          estimated_annual_generation_kwh?: number | null;
          technical_assumptions_snapshot?: Json;
          calculator_snapshot?: Json;
          site_survey_snapshot?: Json;
          currency_code?: string;
          tax_mode?: QuotationTaxMode;
          subtotal_inr?: number;
          discount_inr?: number;
          taxable_amount_inr?: number;
          cgst_inr?: number;
          sgst_inr?: number;
          igst_inr?: number;
          total_tax_inr?: number;
          grand_total_inr?: number;
          advance_amount_inr?: number;
          balance_amount_inr?: number;
          indicative_subsidy_inr?: number;
          subsidy_snapshot?: Json;
          payment_milestones_snapshot?: Json;
          customer_notes?: string | null;
          terms_and_conditions?: string | null;
          footer_text?: string | null;
          internal_review_notes?: string | null;
          issue_date?: string | null;
          valid_until?: string | null;
          rejection_reason?: string | null;
          converted_project_id?: string | null;
          updated_by?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "quotations_company_parent_fkey";
            columns: ["company_id", "parent_quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "quotations_company_lead_fkey";
            columns: ["company_id", "lead_id"];
            isOneToOne: false;
            referencedRelation: "leads";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "quotations_company_survey_fkey";
            columns: ["company_id", "site_survey_id"];
            isOneToOne: false;
            referencedRelation: "site_surveys";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "quotations_company_calculation_fkey";
            columns: ["company_id", "solar_calculation_id"];
            isOneToOne: false;
            referencedRelation: "solar_calculations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_payment_instructions: {
        Row: {
          quotation_id: string;
          company_id: string;
          bank_account_holder_name: string;
          bank_name: string;
          bank_account_number: string;
          bank_ifsc_code: string;
          bank_branch: string | null;
          payment_instructions_note: string | null;
          created_by: string;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          quotation_id: string;
          company_id: string;
          bank_account_holder_name: string;
          bank_name: string;
          bank_account_number: string;
          bank_ifsc_code: string;
          bank_branch?: string | null;
          payment_instructions_note?: string | null;
          created_by: string;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          bank_account_holder_name?: string;
          bank_name?: string;
          bank_account_number?: string;
          bank_ifsc_code?: string;
          bank_branch?: string | null;
          payment_instructions_note?: string | null;
          updated_by?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "quotation_payment_instructions_quote_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: true;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_line_items: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          company_product_id: string | null;
          item_source: QuotationLineItemSource;
          product_name: string;
          sku: string | null;
          category: string | null;
          brand: string | null;
          model_number: string | null;
          description: string | null;
          unit_of_measure: string;
          specifications: Json;
          quantity: number;
          unit_selling_price_inr: number;
          discount_pct: number;
          discount_amount_inr: number;
          line_subtotal_inr: number;
          tax_rate_pct: number;
          tax_amount_inr: number;
          line_total_inr: number;
          display_order: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          quotation_id: string;
          company_product_id?: string | null;
          item_source?: QuotationLineItemSource;
          product_name: string;
          sku?: string | null;
          category?: string | null;
          brand?: string | null;
          model_number?: string | null;
          description?: string | null;
          unit_of_measure?: string;
          specifications?: Json;
          quantity?: number;
          unit_selling_price_inr?: number;
          discount_pct?: number;
          discount_amount_inr?: number;
          line_subtotal_inr?: number;
          tax_rate_pct?: number;
          tax_amount_inr?: number;
          line_total_inr?: number;
          display_order?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          company_product_id?: string | null;
          item_source?: QuotationLineItemSource;
          product_name?: string;
          sku?: string | null;
          category?: string | null;
          brand?: string | null;
          model_number?: string | null;
          description?: string | null;
          unit_of_measure?: string;
          specifications?: Json;
          quantity?: number;
          unit_selling_price_inr?: number;
          discount_pct?: number;
          discount_amount_inr?: number;
          line_subtotal_inr?: number;
          tax_rate_pct?: number;
          tax_amount_inr?: number;
          line_total_inr?: number;
          display_order?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "quotation_line_items_company_quotation_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "quotation_line_items_company_product_fkey";
            columns: ["company_id", "company_product_id"];
            isOneToOne: false;
            referencedRelation: "company_products";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_custom_charges: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          charge_category: QuotationChargeCategory;
          name: string;
          description: string | null;
          unit: string;
          quantity: number;
          unit_price_inr: number;
          discount_pct: number;
          discount_amount_inr: number;
          subtotal_inr: number;
          tax_rate_pct: number;
          tax_amount_inr: number;
          total_inr: number;
          display_order: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          quotation_id: string;
          charge_category?: QuotationChargeCategory;
          name: string;
          description?: string | null;
          unit?: string;
          quantity?: number;
          unit_price_inr?: number;
          discount_pct?: number;
          discount_amount_inr?: number;
          subtotal_inr?: number;
          tax_rate_pct?: number;
          tax_amount_inr?: number;
          total_inr?: number;
          display_order?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          charge_category?: QuotationChargeCategory;
          name?: string;
          description?: string | null;
          unit?: string;
          quantity?: number;
          unit_price_inr?: number;
          discount_pct?: number;
          discount_amount_inr?: number;
          subtotal_inr?: number;
          tax_rate_pct?: number;
          tax_amount_inr?: number;
          total_inr?: number;
          display_order?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "quotation_custom_charges_company_quotation_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_revisions: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          revision_number: number;
          quotation_snapshot: Json;
          line_items_snapshot: Json;
          charges_snapshot: Json;
          assumptions_snapshot: Json;
          revision_reason: string | null;
          created_by: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "quotation_revisions_company_quotation_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_action_idempotency: {
        Row: {
          id: string;
          company_id: string;
          actor_user_id: string;
          action_name: string;
          submission_token: string;
          quotation_id: string;
          quotation_number: string;
          resource_id: string;
          target_fingerprint: string;
          response_message: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "quotation_action_idempotency_company_quote_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_pdf_documents: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          revision_number: number;
          snapshot_hash: string;
          pdf_sha256: string;
          template_version: string;
          includes_payment_instructions: boolean;
          storage_bucket: string;
          storage_path: string;
          file_size_bytes: number;
          is_current: boolean;
          created_by: string | null;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "quotation_pdf_documents_company_quote_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_share_links: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          token_hash: string;
          token_hint: string;
          label: string | null;
          allow_pdf_download: boolean;
          allow_customer_response: boolean;
          expires_at: string;
          revoked_at: string | null;
          revoked_by: string | null;
          revocation_reason: string | null;
          view_count: number;
          download_count: number;
          last_viewed_at: string | null;
          last_downloaded_at: string | null;
          last_response_type: QuotationCustomerResponseType | null;
          last_responded_at: string | null;
          created_by: string;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "quotation_share_links_company_quote_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_customer_responses: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          share_link_id: string;
          submission_token: string;
          response_type: QuotationCustomerResponseType;
          responder_name: string;
          responder_email: string | null;
          responder_phone: string | null;
          confirmation_text: string | null;
          comment: string | null;
          snapshot_hash_at_response: string;
          ip_hash: string;
          user_agent: string | null;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "quotation_customer_responses_company_quote_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "quotation_customer_responses_company_link_fkey";
            columns: ["company_id", "share_link_id"];
            isOneToOne: false;
            referencedRelation: "quotation_share_links";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      quotation_share_events: {
        Row: {
          id: string;
          company_id: string;
          quotation_id: string;
          share_link_id: string;
          event_type: QuotationShareEventType;
          ip_hash: string;
          user_agent: string | null;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "quotation_share_events_company_quote_fkey";
            columns: ["company_id", "quotation_id"];
            isOneToOne: false;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "quotation_share_events_company_link_fkey";
            columns: ["company_id", "share_link_id"];
            isOneToOne: false;
            referencedRelation: "quotation_share_links";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      company_project_counters: {
        Row: {
          company_id: string;
          last_sequence: number;
          last_prefix: string;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      company_project_stage_templates: {
        Row: {
          id: string;
          company_id: string;
          segment: "all" | "residential" | "commercial";
          stage_order: number;
          stage_key: string;
          stage_label: string;
          description: string | null;
          is_terminal: boolean;
          is_mandatory: boolean;
          is_active: boolean;
          created_by: string;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      projects: {
        Row: {
          id: string;
          company_id: string;
          project_number: string;
          project_name: string;
          source_quotation_id: string;
          lead_id: string | null;
          site_survey_id: string | null;
          segment: "residential" | "commercial";
          system_capacity_kw: number | null;
          panel_summary: string | null;
          inverter_summary: string | null;
          customer_name: string;
          customer_phone: string | null;
          customer_email: string | null;
          site_address: string | null;
          city: string | null;
          state: string | null;
          roof_type: string | null;
          discom_name: string | null;
          sanctioned_load_kw: number | null;
          status: ProjectStatus;
          current_stage_key: string;
          current_stage_label: string;
          completed_stages_count: number;
          total_stages_count: number;
          progress_pct: number;
          assigned_pm_user_id: string | null;
          target_start_date: string | null;
          expected_completion_date: string | null;
          actual_start_date: string | null;
          actual_completion_date: string | null;
          notes: string | null;
          created_by: string;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "projects_company_quote_fkey";
            columns: ["company_id", "source_quotation_id"];
            isOneToOne: true;
            referencedRelation: "quotations";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "projects_company_lead_fkey";
            columns: ["company_id", "lead_id"];
            isOneToOne: false;
            referencedRelation: "leads";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "projects_company_survey_fkey";
            columns: ["company_id", "site_survey_id"];
            isOneToOne: false;
            referencedRelation: "site_surveys";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      project_stages: {
        Row: {
          id: string;
          company_id: string;
          project_id: string;
          stage_order: number;
          stage_key: string;
          stage_label: string;
          description: string | null;
          status: ProjectStageStatus;
          is_terminal: boolean;
          is_mandatory: boolean;
          responsible_user_id: string | null;
          target_due_date: string | null;
          started_at: string | null;
          completed_at: string | null;
          completed_by: string | null;
          blocker_reason: string | null;
          notes: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "project_stages_company_project_fkey";
            columns: ["company_id", "project_id"];
            isOneToOne: false;
            referencedRelation: "projects";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      project_team_members: {
        Row: {
          id: string;
          company_id: string;
          project_id: string;
          user_id: string;
          assignment_role: ProjectAssignmentRole;
          assigned_by: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "project_team_members_company_project_fkey";
            columns: ["company_id", "project_id"];
            isOneToOne: false;
            referencedRelation: "projects";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      project_stage_history: {
        Row: {
          id: string;
          company_id: string;
          project_id: string;
          project_stage_id: string;
          stage_key: string;
          stage_label: string;
          from_status: ProjectStageStatus | null;
          to_status: ProjectStageStatus;
          from_responsible_user_id: string | null;
          to_responsible_user_id: string | null;
          reason: string | null;
          notes: string | null;
          changed_by: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "project_stage_history_company_project_fkey";
            columns: ["company_id", "project_id"];
            isOneToOne: false;
            referencedRelation: "projects";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "project_stage_history_company_stage_fkey";
            columns: ["company_id", "project_stage_id"];
            isOneToOne: false;
            referencedRelation: "project_stages";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      project_action_idempotency: {
        Row: {
          id: string;
          company_id: string;
          actor_user_id: string;
          action_name: string;
          submission_token: string;
          project_id: string;
          project_number: string;
          resource_id: string;
          target_fingerprint: string;
          response_message: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "project_action_idempotency_company_project_fkey";
            columns: ["company_id", "project_id"];
            isOneToOne: false;
            referencedRelation: "projects";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      warehouses: {
        Row: {
          id: string;
          company_id: string;
          name: string;
          code: string | null;
          warehouse_type: WarehouseType;
          address: string | null;
          city: string | null;
          state: string | null;
          pin_code: string | null;
          is_default: boolean;
          is_active: boolean;
          created_by: string | null;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          name: string;
          code?: string | null;
          warehouse_type?: WarehouseType;
          address?: string | null;
          city?: string | null;
          state?: string | null;
          pin_code?: string | null;
          is_default?: boolean;
          is_active?: boolean;
          created_by?: string | null;
        };
        Update: {
          name?: string;
          code?: string | null;
          warehouse_type?: WarehouseType;
          address?: string | null;
          city?: string | null;
          state?: string | null;
          pin_code?: string | null;
          is_default?: boolean;
          is_active?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "warehouses_company_id_fkey";
            columns: ["company_id"];
            isOneToOne: false;
            referencedRelation: "companies";
            referencedColumns: ["id"];
          },
        ];
      };
      inventory_balances: {
        Row: {
          id: string;
          company_id: string;
          warehouse_id: string;
          company_product_id: string;
          on_hand_qty: number;
          reserved_qty: number;
          damaged_qty: number;
          reorder_level: number | null;
          last_movement_at: string | null;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_balances_company_warehouse_fkey";
            columns: ["company_id", "warehouse_id"];
            isOneToOne: false;
            referencedRelation: "warehouses";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_balances_company_product_fkey";
            columns: ["company_id", "company_product_id"];
            isOneToOne: false;
            referencedRelation: "company_products";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      inventory_movements: {
        Row: {
          id: string;
          company_id: string;
          company_product_id: string;
          warehouse_id: string;
          source_warehouse_id: string | null;
          destination_warehouse_id: string | null;
          transfer_group_id: string | null;
          movement_type: InventoryMovementType;
          quantity: number;
          project_id: string | null;
          reference_type: string | null;
          reference_id: string | null;
          reason: string | null;
          notes: string | null;
          created_by: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_movements_company_product_fkey";
            columns: ["company_id", "company_product_id"];
            isOneToOne: false;
            referencedRelation: "company_products";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_movements_company_warehouse_fkey";
            columns: ["company_id", "warehouse_id"];
            isOneToOne: false;
            referencedRelation: "warehouses";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_movements_company_src_warehouse_fkey";
            columns: ["company_id", "source_warehouse_id"];
            isOneToOne: false;
            referencedRelation: "warehouses";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_movements_company_dst_warehouse_fkey";
            columns: ["company_id", "destination_warehouse_id"];
            isOneToOne: false;
            referencedRelation: "warehouses";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_movements_company_project_fkey";
            columns: ["company_id", "project_id"];
            isOneToOne: false;
            referencedRelation: "projects";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      inventory_valuations: {
        Row: {
          id: string;
          company_id: string;
          warehouse_id: string;
          company_product_id: string;
          usable_value_inr: number;
          avg_unit_cost_inr: number;
          damaged_cost_basis_inr: number;
          cumulative_writeoff_inr: number;
          cumulative_impairment_inr: number;
          currency_code: string;
          last_valued_at: string | null;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_valuations_balance_fkey";
            columns: ["company_id", "warehouse_id", "company_product_id"];
            isOneToOne: true;
            referencedRelation: "inventory_balances";
            referencedColumns: [
              "company_id",
              "warehouse_id",
              "company_product_id",
            ];
          },
        ];
      };
      inventory_movement_costs: {
        Row: {
          id: string;
          company_id: string;
          movement_id: string;
          source_issue_movement_id: string | null;
          qty_before: number;
          qty_after: number;
          damaged_qty_before: number;
          damaged_qty_after: number;
          unit_cost_inr: number;
          usable_value_before_inr: number;
          usable_value_after_inr: number;
          usable_value_delta_inr: number;
          damaged_basis_before_inr: number;
          damaged_basis_after_inr: number;
          damaged_basis_delta_inr: number;
          recovered_value_inr: number | null;
          writeoff_expense_inr: number;
          impairment_loss_inr: number;
          currency_code: string;
          created_by: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_movement_costs_company_movement_fkey";
            columns: ["company_id", "movement_id"];
            isOneToOne: true;
            referencedRelation: "inventory_movements";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_movement_costs_company_source_issue_fkey";
            columns: ["company_id", "source_issue_movement_id"];
            isOneToOne: false;
            referencedRelation: "inventory_movements";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      inventory_action_idempotency: {
        Row: {
          id: string;
          company_id: string;
          submission_token: string;
          action_name: InventoryActionName;
          actor_user_id: string;
          target_fingerprint: string;
          movement_id: string | null;
          response_payload: Json;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_action_idempotency_movement_fk";
            columns: ["company_id", "movement_id"];
            isOneToOne: false;
            referencedRelation: "inventory_movements";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      inventory_reorder_audit_logs: {
        Row: {
          id: string;
          company_id: string;
          warehouse_id: string;
          company_product_id: string;
          balance_id: string;
          previous_reorder_level: number | null;
          new_reorder_level: number | null;
          reason: string | null;
          changed_by: string;
          changed_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_reorder_audit_logs_warehouse_fk";
            columns: ["company_id", "warehouse_id"];
            isOneToOne: false;
            referencedRelation: "warehouses";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_reorder_audit_logs_product_fk";
            columns: ["company_id", "company_product_id"];
            isOneToOne: false;
            referencedRelation: "company_products";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_reorder_audit_logs_balance_fk";
            columns: ["company_id", "balance_id"];
            isOneToOne: false;
            referencedRelation: "inventory_balances";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      inventory_serial_numbers: {
        Row: {
          id: string;
          company_id: string;
          company_product_id: string;
          warehouse_id: string | null;
          serial_number: string;
          normalized_serial: string;
          status: InventorySerialStatus;
          notes: string | null;
          created_by: string;
          updated_by: string;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_serial_numbers_product_fk";
            columns: ["company_id", "company_product_id"];
            isOneToOne: false;
            referencedRelation: "company_products";
            referencedColumns: ["company_id", "id"];
          },
          {
            foreignKeyName: "inventory_serial_numbers_warehouse_fk";
            columns: ["company_id", "warehouse_id"];
            isOneToOne: false;
            referencedRelation: "warehouses";
            referencedColumns: ["company_id", "id"];
          },
        ];
      };
      inventory_movement_serials: {
        Row: {
          id: string;
          company_id: string;
          movement_id: string;
          company_product_id: string;
          serial_id: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "inventory_movement_serials_movement_fk";
            columns: ["company_id", "movement_id", "company_product_id"];
            isOneToOne: false;
            referencedRelation: "inventory_movements";
            referencedColumns: ["company_id", "id", "company_product_id"];
          },
          {
            foreignKeyName: "inventory_movement_serials_serial_fk";
            columns: ["company_id", "company_product_id", "serial_id"];
            isOneToOne: false;
            referencedRelation: "inventory_serial_numbers";
            referencedColumns: ["company_id", "company_product_id", "id"];
          },
        ];
      };
    };
    Views: Record<string, never>;
    Functions: {
      create_company_workspace: {
        Args: {
          p_name: string;
          p_business_type: BusinessType;
          p_slug?: string | null;
          p_primary_color?: string | null;
        };
        Returns: string;
      };
      create_company_product_with_cost: {
        Args: {
          p_company_id: string;
          p_shared_product_id: string | null;
          p_preferred_supplier_id: string | null;
          p_name: string;
          p_sku: string | null;
          p_category: string;
          p_product_type: string;
          p_brand: string | null;
          p_model_number: string | null;
          p_description: string | null;
          p_unit_of_measure: string;
          p_segment_compatibility: string;
          p_image_url: string | null;
          p_specifications: Json;
          p_is_available: boolean;
          p_currency_code: string;
          p_selling_price_inr: number;
          p_gst_rate_pct: number;
          p_default_discount_pct: number;
          p_min_selling_price_inr: number | null;
          p_write_cost: boolean;
          p_purchase_cost_inr: number;
          p_internal_pricing_notes: string | null;
        };
        Returns: string;
      };
      update_company_product_with_cost: {
        Args: {
          p_company_id: string;
          p_product_id: string;
          p_preferred_supplier_id: string | null;
          p_name: string;
          p_sku: string | null;
          p_category: string;
          p_product_type: string;
          p_brand: string | null;
          p_model_number: string | null;
          p_description: string | null;
          p_unit_of_measure: string;
          p_segment_compatibility: string;
          p_image_url: string | null;
          p_specifications: Json;
          p_is_available: boolean;
          p_selling_price_inr: number;
          p_gst_rate_pct: number;
          p_default_discount_pct: number;
          p_min_selling_price_inr: number | null;
          p_write_cost: boolean;
          p_purchase_cost_inr: number;
          p_internal_pricing_notes: string | null;
        };
        Returns: string;
      };
      update_company_product_pricing_with_cost: {
        Args: {
          p_company_id: string;
          p_product_id: string;
          p_selling_price_inr: number;
          p_gst_rate_pct: number;
          p_default_discount_pct: number;
          p_min_selling_price_inr: number | null;
          p_write_cost: boolean;
          p_purchase_cost_inr: number;
          p_internal_pricing_notes: string | null;
        };
        Returns: string;
      };
      save_company_quotation_profile: {
        Args: {
          p_company_id: string;
          p_legal_name: string | null;
          p_gstin: string | null;
          p_pan: string | null;
          p_registered_address: string | null;
          p_city: string | null;
          p_state: string | null;
          p_pin_code: string | null;
          p_contact_email: string | null;
          p_contact_phone: string | null;
          p_signatory_name: string | null;
          p_signatory_designation: string | null;
          p_bank_account_holder_name: string | null;
          p_bank_name: string | null;
          p_bank_account_number: string | null;
          p_bank_ifsc_code: string | null;
          p_bank_branch: string | null;
          p_logo_url: string | null;
          p_primary_color: string | null;
        };
        Returns: string;
      };
      create_quotation_revision: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_revision_reason?: string | null;
        };
        Returns: string;
      };
      create_draft_quotation_atomic: {
        Args: {
          p_company_id: string;
          p_payload: Json;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      update_draft_quotation_header_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_payload: Json;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      add_quotation_line_item_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_payload: Json;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      update_quotation_line_item_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_line_item_id: string;
          p_payload: Json;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      remove_quotation_line_item_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_line_item_id: string;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      add_quotation_custom_charge_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_payload: Json;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      update_quotation_custom_charge_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_charge_id: string;
          p_payload: Json;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      remove_quotation_custom_charge_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_charge_id: string;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      transition_quotation_status_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_expected_from_status: string;
          p_target_status: string;
          p_internal_review_notes?: string | null;
          p_update_review_notes?: boolean;
          p_rejection_reason?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      create_quotation_revision_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_revision_reason?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      check_public_rate_limit: {
        Args: {
          _scope_key: string;
          _window_seconds: number;
          _max_requests: number;
        };
        Returns: Json;
      };
      record_quotation_pdf_document_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_actor_user_id: string;
          p_document_id: string;
          p_revision_number: number;
          p_expected_status: string;
          p_expected_updated_at: string;
          p_snapshot_hash: string;
          p_pdf_sha256: string;
          p_template_version: string;
          p_file_size_bytes: number;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      create_quotation_share_link_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_actor_user_id: string;
          p_token_hash: string;
          p_token_hint: string;
          p_label: string | null;
          p_allow_pdf_download: boolean;
          p_allow_customer_response: boolean;
          p_expires_at: string;
          p_replace_existing?: boolean;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      revoke_quotation_share_link_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_share_link_id: string;
          p_actor_user_id: string;
          p_revocation_reason?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      get_public_proposal_by_token: {
        Args: {
          p_token_hash: string;
        };
        Returns: Json;
      };
      get_public_proposal_pdf_source: {
        Args: {
          p_token_hash: string;
        };
        Returns: Json;
      };
      record_public_proposal_event_atomic: {
        Args: {
          p_token_hash: string;
          p_event_type: string;
          p_ip_hash: string;
          p_user_agent?: string | null;
          p_log_view_activity?: boolean;
        };
        Returns: Json;
      };
      record_public_quotation_response: {
        Args: {
          p_token_hash: string;
          p_submission_token: string;
          p_response_type: string;
          p_responder_name: string;
          p_responder_email: string | null;
          p_responder_phone: string | null;
          p_confirmation_text: string | null;
          p_comment: string | null;
          p_client_snapshot_hash: string;
          p_verified_snapshot_hash: string;
          p_ip_hash: string;
          p_user_agent?: string | null;
        };
        Returns: Json;
      };
      convert_quotation_to_project_atomic: {
        Args: {
          p_company_id: string;
          p_quotation_id: string;
          p_project_name?: string | null;
          p_assigned_pm_user_id?: string | null;
          p_target_start_date?: string | null;
          p_expected_completion_date?: string | null;
          p_notes?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      transition_project_stage_atomic: {
        Args: {
          p_company_id: string;
          p_project_id: string;
          p_stage_id: string;
          p_target_status: ProjectStageStatus;
          p_responsible_user_id?: string | null;
          p_update_responsible?: boolean;
          p_target_due_date?: string | null;
          p_update_due_date?: boolean;
          p_blocker_reason?: string | null;
          p_notes?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      update_project_details_atomic: {
        Args: {
          p_company_id: string;
          p_project_id: string;
          p_project_name: string;
          p_status: ProjectStatus;
          p_assigned_pm_user_id?: string | null;
          p_target_start_date?: string | null;
          p_expected_completion_date?: string | null;
          p_site_address?: string | null;
          p_notes?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      assign_project_member_atomic: {
        Args: {
          p_company_id: string;
          p_project_id: string;
          p_user_id: string;
          p_assignment_role: ProjectAssignmentRole;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      remove_project_member_atomic: {
        Args: {
          p_company_id: string;
          p_project_id: string;
          p_user_id: string;
        };
        Returns: Json;
      };
      set_default_warehouse_atomic: {
        Args: {
          p_company_id: string;
          p_warehouse_id: string;
        };
        Returns: string;
      };
      set_inventory_reorder_level_atomic: {
        Args: {
          p_company_id: string;
          p_warehouse_id: string;
          p_company_product_id: string;
          p_reorder_level?: number | null;
          p_reason?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      record_opening_stock_atomic: {
        Args: {
          p_company_id: string;
          p_warehouse_id: string;
          p_company_product_id: string;
          p_quantity: number;
          p_unit_cost_inr: number;
          p_serial_numbers?: string[] | null;
          p_reason?: string | null;
          p_notes?: string | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      record_stock_adjustment_in_atomic: {
        Args: {
          p_company_id: string;
          p_warehouse_id: string;
          p_company_product_id: string;
          p_quantity: number;
          p_unit_cost_inr: number;
          p_reason: string;
          p_notes: string;
          p_serial_numbers?: string[] | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
      record_stock_adjustment_out_atomic: {
        Args: {
          p_company_id: string;
          p_warehouse_id: string;
          p_company_product_id: string;
          p_quantity: number;
          p_reason: string;
          p_notes: string;
          p_serial_numbers?: string[] | null;
          p_submission_token?: string | null;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}

export type Tables<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Row"];
export type TablesInsert<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Insert"];
export type TablesUpdate<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Update"];
