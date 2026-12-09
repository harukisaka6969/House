import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { deleteRelationship, getRelationshipDetail, updateRelationship } from "@/lib/network";
import { idSchema, networkError, relationshipUpdateSchema } from "@/lib/networkSchemas";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    return NextResponse.json(await getRelationshipDetail(id));
  } catch (e) {
    return networkError(e);
  }
}

export async function PUT(req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    const input = relationshipUpdateSchema.parse(await req.json());
    return NextResponse.json({ relationship: await updateRelationship(id, input) });
  } catch (e) {
    return networkError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    await deleteRelationship(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return networkError(e);
  }
}
