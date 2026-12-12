/**
 * qa-inflight.ts — unit tests for `shareInflight()` coalescing & error semantics.
 *
 * Run: npx tsx scripts/qa-inflight.ts
 */
import { shareInflight } from "../src/lib/server/inflight";

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function group(title: string): void {
  console.log(`\n  ${title}`);
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  console.log("Sonic QA — in-flight coalescing\n===============================");

  group("concurrent callers share one factory run");
  {
    let runs = 0;
    let joins = 0;
    const factory = async () => {
      runs += 1;
      await delay(30);
      return { value: 42 };
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        shareInflight("qa", "key-1", factory, { onJoin: () => { joins += 1; } }),
      ),
    );
    check("factory ran exactly once", runs === 1, `runs=${runs}`);
    check("onJoin fired 5 times", joins === 5, `joins=${joins}`);
    check(
      "all callers received identical result object",
      results.every((r) => r === results[0] && r.value === 42),
    );
  }

  group("rejection reaches all callers and frees key afterwards");
  {
    let attempt = 0;
    const failingFactory = async () => {
      attempt += 1;
      await delay(20);
      throw new Error(`boom-${attempt}`);
    };
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, () => shareInflight("qa", "fail-key", failingFactory)),
    );
    check(
      "all 4 callers rejected with same error",
      settled.every(
        (s) => s.status === "rejected" && (s.reason as Error).message === "boom-1",
      ),
    );
    check("factory ran once for failing wave", attempt === 1, `attempt=${attempt}`);

    // Subsequent call after settlement must run fresh (no negative caching)
    const recovered = await shareInflight("qa", "fail-key", async () => "ok-now");
    check("next call after failure runs fresh", recovered === "ok-now", `got ${recovered}`);
  }

  group("different keys and namespaces do not interfere");
  {
    let countA = 0;
    let countB = 0;
    let countNs = 0;
    const [a, b, ns] = await Promise.all([
      shareInflight("ns1", "k", async () => {
        countA += 1;
        await delay(25);
        return "A";
      }),
      shareInflight("ns1", "k2", async () => {
        countB += 1;
        await delay(25);
        return "B";
      }),
      shareInflight("ns2", "k", async () => {
        countNs += 1;
        await delay(25);
        return "NS";
      }),
    ]);
    check("distinct keys ran independently", countA === 1 && countB === 1 && countNs === 1);
    check("values match keys", a === "A" && b === "B" && ns === "NS");
  }

  group("second wave after settling runs again");
  {
    let runs = 0;
    const factory = async () => {
      runs += 1;
      await delay(15);
      return `wave-${runs}`;
    };
    const w1 = await shareInflight("qa", "wave", factory);
    const w2 = await shareInflight("qa", "wave", factory);
    check("two sequential waves ran factory twice", runs === 2 && w1 === "wave-1" && w2 === "wave-2");
  }

  const total = passed + failures.length;
  console.log(`\n${passed}/${total} passed`);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}):`);
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log("all green");
  }
}

main().catch((err) => {
  console.error("\nqa-inflight crashed:", err);
  process.exitCode = 1;
});
