import "server-only";
import { NextResponse } from "next/server";
import { getSession, type SessionPayload } from "./session";
import { NETWORK_OWNER_SLUG } from "./networkGraph";

export class ApiError extends Error {
  constructor(public status: number, message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

/** Requires a valid session. If `slug` is given, the session's slug must match it exactly — this is what stops Haruki's session from opening /arisa's data (spec §3.4). */
export async function requireSession(slug?: string): Promise<SessionPayload> {
  const session = await getSession();
  if (!session) throw new ApiError(401, "認証が必要です");
  if (slug && session.slug !== slug) throw new ApiError(403, "このアカウントにはアクセスできません");
  return session;
}

/** Owner-only data APIs (v2 spec §5.4): a family-role session gets 403 on every financial-data endpoint. */
export async function requireOwnerSession(slug?: string): Promise<SessionPayload> {
  const session = await requireSession(slug);
  if (session.role !== "owner") throw new ApiError(403, "この操作には権限がありません");
  return session;
}

/** Family-role read-only APIs (v2 spec §5.4): only a family session may call these; owners use their own full-data routes. */
export async function requireFamilySession(): Promise<SessionPayload> {
  const session = await requireSession();
  if (session.role !== "family") throw new ApiError(403, "この操作には権限がありません");
  return session;
}

/** 共用ダッシュボード（/api/kiosk）専用: owner本人 または kioskロール（他のどのAPIにもアクセスできない専用の閲覧用ログイン）のみ許可する。 */
export async function requireKioskOrOwnerSession(): Promise<SessionPayload> {
  const session = await requireSession();
  if (session.role !== "owner" && session.role !== "kiosk") throw new ApiError(403, "この操作には権限がありません");
  return session;
}

/** 人間関係ネットワーク専用: 遥希（NETWORK_OWNER_SLUG）の owner セッション以外は、アリサ・家族・キオスクも含めて403。 */
export async function requireNetworkSession(): Promise<SessionPayload> {
  const session = await requireOwnerSession();
  if (session.slug !== NETWORK_OWNER_SLUG) throw new ApiError(403, "この機能にはアクセスできません");
  return session;
}

export function errorResponse(e: unknown): NextResponse {
  if (e instanceof ApiError) {
    return NextResponse.json({ error: e.message, ...e.extra }, { status: e.status });
  }
  console.error(e);
  return NextResponse.json({ error: "internal error" }, { status: 500 });
}
