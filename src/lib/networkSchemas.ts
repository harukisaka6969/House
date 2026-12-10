import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse } from "./apiAuth";

/** 人間関係ネットワークAPIの入力検証。 */

const optText = (max: number) => z.string().max(max).nullable().optional();
const uuid = z.string().uuid();

export const personSchema = z.object({
  name: z.string().trim().min(1).max(100),
  name_kana: optText(100),
  nickname: optText(100),
  aliases: z.array(z.string().max(100)).max(30).optional(),
  group_name: z.string().trim().min(1).max(40),
  tags: z.array(z.string().max(40)).max(20).optional(),
  how_met: optText(2000),
  notes: optText(10000),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const precision = z.enum(["day", "month", "year"]);

const relationshipFields = {
  type: z.string().trim().min(1).max(40),
  intimacy: z.number().int().min(1).max(5).nullable(),
  notes: optText(5000),
  first_met: isoDate.nullable().optional(),
  first_met_precision: precision.nullable().optional(),
  how_met: optText(2000),
};
export const relationshipCreateSchema = z.object({ person_a_id: uuid, person_b_id: uuid, ...relationshipFields });
export const relationshipUpdateSchema = z.object(relationshipFields);

export const meetingSchema = z.object({
  date: isoDate,
  date_precision: precision,
  place: optText(200),
  title: z.string().trim().min(1).max(200),
  episode: optText(20000),
  self_attended: z.boolean(),
  participant_ids: z.array(uuid).min(1).max(200),
});

export const idSchema = uuid;

/** ルートハンドラ共通のエラー変換（zod → 400）。 */
export function networkError(e: unknown): NextResponse {
  if (e instanceof z.ZodError) return NextResponse.json({ error: e.issues[0]?.message ?? "invalid request" }, { status: 400 });
  return errorResponse(e);
}
