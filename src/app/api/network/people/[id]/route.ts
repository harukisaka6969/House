import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { deletePerson, getPersonDetail, updatePerson } from "@/lib/network";
import { idSchema, networkError, personSchema } from "@/lib/networkSchemas";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    return NextResponse.json(await getPersonDetail(id));
  } catch (e) {
    return networkError(e);
  }
}

export async function PUT(req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    const input = personSchema.parse(await req.json());
    return NextResponse.json({ person: await updatePerson(id, input) });
  } catch (e) {
    return networkError(e);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    await requireNetworkSession();
    const id = idSchema.parse((await ctx.params).id);
    await deletePerson(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return networkError(e);
  }
}
