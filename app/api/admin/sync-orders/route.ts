import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const maxDuration = 60;

const admin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const OPEN = ["pending", "processing", "in_progress"];

const MAP: Record<string, string> = {
  queued: "pending",
  pending: "pending",
  processing: "processing",
  "in progress": "in_progress",
  completed: "completed",
  partial: "partial",
  canceled: "canceled",
  cancelled: "canceled",
  refunded: "canceled",
  fail: "failed",
  failed: "failed",
};

async function refund(userId: string, amount: number) {
  if (!(amount > 0)) return;
  for (let i = 0; i < 3; i++) {
    const { data: w } = await admin
      .from("wallets")
      .select("id, balance")
      .eq("user_id", userId)
      .eq("currency", "KES")
      .maybeSingle();
    if (!w) return;
    const newBal = Number(w.balance) + amount;
    const { data: upd } = await admin
      .from("wallets")
      .update({ balance: newBal })
      .eq("id", w.id)
      .eq("balance", w.balance)
      .select("id");
    if (upd && upd.length > 0) {
      await admin.from("wallet_transactions").insert({
        wallet_id: w.id,
        user_id: userId,
        type: "refund",
        amount,
        balance_after: newBal,
        currency: "KES",
      });
      return;
    }
  }
}

// Applies one status update. The .in("status", OPEN) guard means only the first
// update that moves an order out of an open status wins, so a refund is never paid twice.
async function applyStatus(
  o: any,
  rawStatus: unknown,
  startRaw: unknown,
  remainingRaw: unknown
) {
  const status = MAP[String(rawStatus ?? "").trim().toLowerCase()];
  if (!status) return { changed: 0, refunded: 0 };

  const startCount = parseInt(String(startRaw));
  const remaining = parseInt(String(remainingRaw));

  const { data: moved } = await admin
    .from("orders")
    .update({
      status,
      start_count: Number.isFinite(startCount) ? startCount : null,
      remaining: Number.isFinite(remaining) ? remaining : null,
    })
    .eq("id", o.id)
    .in("status", OPEN)
    .select("id");

  if (!moved || moved.length === 0) return { changed: 0, refunded: 0 };

  const changed = status !== o.status ? 1 : 0;
  let refunded = 0;

  if (status === "canceled" || status === "failed") {
    await refund(o.user_id, Number(o.charge));
    refunded = 1;
  } else if (status === "partial" && o.quantity > 0 && remaining > 0) {
    const back = (Number(o.charge) * Math.min(remaining, o.quantity)) / o.quantity;
    await refund(o.user_id, Math.round(back * 100) / 100);
    refunded = 1;
  }
  return { changed, refunded };
}

export async function GET(req: Request) {
  const key = new URL(req.url).searchParams.get("key");
  const bearer = req.headers.get("authorization");
  const okKey =
    !!process.env.ADMIN_IMPORT_KEY && key === process.env.ADMIN_IMPORT_KEY;
  const okCron =
    !!process.env.CRON_SECRET && bearer === `Bearer ${process.env.CRON_SECRET}`;
  if (!okKey && !okCron) {
    return NextResponse.json({ error: "Not allowed" }, { status: 401 });
  }

  const apiKey = process.env.DIGITEX_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "DIGITEX_API_KEY is not set in Vercel" },
      { status: 500 }
    );
  }
  const apiUrl =
    process.env.DIGITEX_API_URL || "https://digitexsmartsolutions.com/api/v2";

  const { data: open } = await admin
    .from("orders")
    .select("id, user_id, quantity, charge, provider_order_id, status, provider")
    .in("status", OPEN)
    .eq("provider", "digitex")
    .not("provider_order_id", "is", null)
    .order("created_at", { ascending: true })
    .limit(100);

  if (!open || open.length === 0) {
    return NextResponse.json({ ok: true, checked: 0, changed: 0 });
  }

  const orders = open as any[];
  let changed = 0;
  let refunded = 0;
  const problems: string[] = [];

  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        key: apiKey,
        action: "status",
        orders: orders.map((o) => o.provider_order_id).join(","),
      }),
      cache: "no-store",
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      problems.push("Digitex did not return JSON");
    }
    if (data) {
      for (const o of orders) {
        const s = data?.[String(o.provider_order_id)];
        if (!s || s.error) continue;
        const r = await applyStatus(
          o,
          s.status,
          s.start_count,
          s.remains ?? s.remaining
        );
        changed += r.changed;
        refunded += r.refunded;
      }
    }
  } catch {
    problems.push("Digitex request failed");
  }

  return NextResponse.json({
    ok: true,
    checked: orders.length,
    changed,
    refunded,
    ...(problems.length ? { problems } : {}),
  });
}
