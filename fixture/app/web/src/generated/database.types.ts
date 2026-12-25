// planted: code.control-generated-types (control)
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export interface Database {
  public: {
    Tables: {
      tasting_notes: {
        Row: { id: number; remark: string; extra: Json | null };
        Insert: { id?: never; remark: string; extra?: Json | null };
        Update: { id?: never; remark?: string; extra?: Json | null };
      };
    };
  };
}
