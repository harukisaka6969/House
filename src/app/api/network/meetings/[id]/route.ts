import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { deleteMeeting, saveMeeting } from "@/lib/network";
import { idSchema, meetingSchema, networkError } from "@/lib/networkSchemas";

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    const input = meetingSchema.parse(await req.json());
    return NextResponse.json({ id: await saveMeeting(id, input) });
  } catch (e) {
    return networkError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    await deleteMeeting(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return networkError(e);
  }
}
