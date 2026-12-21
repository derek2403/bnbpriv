import { connection } from "next/server";
import { loadQuotes } from "../../../../../wallet-ui/quotes";
export async function GET() {
  await connection();
  return Response.json(await loadQuotes(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
