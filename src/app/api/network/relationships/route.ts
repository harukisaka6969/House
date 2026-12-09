import { NextResponse } from "next/server";
import { requireNetworkSession } from "@/lib/apiAuth";
import { createRelationship } from "@/lib/network";
import { networkError, relationshipCreateSchema } from "@/lib/networkSchemas";

export async function POST(req: Request) {
  try {
    await requireNetworkSession();
    const input = relationshipCreateSchema.parse(await req.json());
    return NextResponse.json({ relationship: await createRelationship(input) });
  } catch (e) {
    return networkError(e);
  }
}
