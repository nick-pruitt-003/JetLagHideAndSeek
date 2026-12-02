import { webcrypto } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
    type CardDef,
    Deck,
    type DeckState,
    unlock,
} from "@/lib/virtual-deck/engine";

// Made-up cards: the real text is private and never appears in the repo.
const card = (id: string, kind: CardDef["kind"], extra = {}): CardDef => ({
    id,
    name: id,
    kind,
    qty: 2,
    text: "",
    ...extra,
});
const defs: CardDef[] = [
    card("t10", "time", { qty: 12, minutes: [4, 6, 10] }),
    card("t30", "time", { qty: 4, minutes: [12, 18, 30] }),
    card("trand", "time", { multiplier: [4, 6, 10] }),
    card("veto", "power", { qty: 4 }),
    card("duplicate", "power", { duplicate: true }),
    card("move", "power", { pay: { all: true }, noCopy: true }),
    card("swap", "power", { pay: { n: 1 }, draw: 2 }),
    card("expand", "power", { draw: 1, limit: 1 }),
    card("extra", "curse", { lasts: true, rule: "beholder" }),
    card("gamble", "curse", { lasts: true, rule: "fortuna" }),
    card("bundle", "curse", { lasts: true, rule: "pocketwatch", limit: -1 }),
    card("onlytime", "curse", {
        lasts: true,
        rule: "sandman",
        pay: { all: true, not: "time" },
    }),
    card("free", "curse", { lasts: true, rule: "freeNext", limit: 3 }),
    card("radars", "curse", {
        lasts: true,
        rule: "bermuda",
        pay: { n: 2, kind: "curse" },
    }),
    card("more", "curse", { lasts: true, rule: "connoisseur" }),
    card("daze", "curse", {
        lasts: true,
        rule: "concussion",
        ruleTimer: [20, 40, 75],
    }),
    card("costly", "curse", { lasts: true, pay: { minutes: [12, 18, 30] } }),
    card("search", "curse", { pay: { all: true }, search: true }),
    card("guess", "curse", {
        lasts: true,
        follow: { label: "Wrong", draw: 2, timer: [30, 60, 90] },
    }),
];
const total = defs.reduce((n, d) => n + d.qty, 0) + 1; // + the starting Veto

/** Seeded, so failures repeat. */
const seeded = (seed: number) => (below: number) => {
    seed = (seed * 16807) % 2147483647;
    return seed % below;
};
const all = (s: DeckState) => [
    ...s.deck,
    ...s.hand,
    ...s.out,
    ...(s.tray?.cards ?? []),
];
const intact = (s: DeckState) => {
    expect(all(s)).toHaveLength(total);
    expect(new Set(all(s)).size).toBe(total);
};
/** A medium round with exactly these cards in hand. */
const holding = (deck: Deck, ...hand: string[]): DeckState => {
    const s = deck.newRound(1);
    return {
        ...s,
        hand,
        deck: [...s.deck, ...s.hand].filter((c) => !hand.includes(c)),
    };
};
const now = 1_000_000;

describe("virtual deck", () => {
    it("starts with one extra Veto and the whole deck shuffled", () => {
        const s = new Deck(defs, seeded(1)).newRound(1);
        expect(s.hand).toEqual(["veto#start"]);
        expect(s.deck).toHaveLength(total - 1);
        intact(s);
    });

    it("pays the Expert rewards for each question type", () => {
        const deck = new Deck(defs, seeded(2));
        const s = deck.newRound(1);
        const pay = (...a: Parameters<Deck["reward"]>) => {
            const { draw, keep } = deck.reward(...a);
            return [draw, keep];
        };
        expect(pay(s, "photos", true)).toEqual([1, 1]);
        expect(pay(s, "weather", false)).toEqual([2, 1]);
        expect(pay(s, "matching", true)).toEqual([2, 1]);
        expect(pay(s, "radar", false)).toEqual([4, 2]);
    });

    it("returns unkept cards to the deck and enforces the keep limit", () => {
        const deck = new Deck(defs, seeded(3));
        const s = deck.answer(deck.newRound(1), "radar", false, now);
        const cards = s.tray?.cards ?? [];
        expect(cards).toHaveLength(4);
        expect(() => deck.keep(s, cards.slice(0, 3))).toThrow();
        const kept = deck.keep(s, cards.slice(0, 2));
        expect(kept.hand).toHaveLength(3);
        expect(kept.deck).toEqual(expect.arrayContaining(cards.slice(2)));
        intact(kept);
    });

    it("changes rewards while curses are active", () => {
        const deck = new Deck(defs, seeded(4));
        let s = holding(deck, "extra#0", "more#0", "daze#0");
        s = deck.play(s, "extra#0", { now });
        expect(deck.reward(s, "matching", true)).toMatchObject({
            draw: 2,
            keep: 2,
        });
        expect(deck.reward(s, "matching", false)).toMatchObject({
            draw: 4,
            keep: 3,
        });
        expect(deck.reward(s, "photos", true).free).toBe(true);
        s = deck.play(s, "more#0", { now, note: "weather" });
        expect(deck.reward(s, "weather", true)).toMatchObject({
            draw: 3,
            keep: 2,
        });
        s = deck.play(s, "daze#0", { now });
        s = deck.answer(s, "radar", false, now);
        expect(s.active.find((a) => a.id === "daze")?.until).toBe(
            now + 40 * 60_000,
        );
    });

    it("uses up a free question once", () => {
        const deck = new Deck(defs, seeded(5));
        let s = deck.play(holding(deck, "free#0"), "free#0", { now });
        expect(s.limit).toBe(9);
        s = deck.answer(s, "radar", false, now);
        expect(s.tray).toBeNull();
        expect(deck.reward(s, "radar", false).draw).toBe(4);
    });

    it("keeps radars at draw 2 until one hits", () => {
        const deck = new Deck(defs, seeded(6));
        let s = holding(deck, "radars#0", "free#0", "free#1", "t10#0");
        expect(() =>
            deck.play(s, "radars#0", { now, paid: ["free#0", "t10#0"] }),
        ).toThrow();
        s = deck.play(s, "radars#0", { now, paid: ["free#0", "free#1"] });
        expect(deck.reward(s, "radar", false).draw).toBe(2);
        s = deck.keep(deck.answer(s, "radar", false, now), []);
        expect(s.active).toHaveLength(1);
        s = deck.keep(deck.answer(s, "radar", true, now), []);
        expect(s.active).toHaveLength(0);
        intact(s);
    });

    it("pays a gamble twice or not at all", () => {
        for (const [face, rewards] of [
            [3, 0],
            [4, 2],
        ]) {
            const deck = new Deck(defs, (below) =>
                below === 6 ? face - 1 : below - 1,
            );
            let s = deck.play(holding(deck, "gamble#0"), "gamble#0", { now });
            s = deck.answer(s, "weather", true, now, true);
            let seen = 0;
            while (s.tray) {
                seen++;
                s = deck.keep(s, s.tray.cards.slice(0, 1));
            }
            expect(seen).toBe(rewards);
            intact(s);
        }
    });

    it("counts several time bonuses as one keep", () => {
        const deck = new Deck(defs, seeded(7));
        const s = deck.play(holding(deck, "bundle#0"), "bundle#0", { now });
        expect(s.limit).toBe(5);
        expect(deck.keepCount(s, ["t10#0", "t10#1", "veto#0"])).toBe(2);
    });

    it("removes everything but time bonuses for the round", () => {
        const deck = new Deck(defs, seeded(8));
        const s = deck.play(
            holding(deck, "onlytime#0", "t10#0", "veto#0"),
            "onlytime#0",
            { now },
        );
        expect(s.hand).toEqual(["t10#0"]);
        expect(s.deck.every((c) => deck.def(c).kind === "time")).toBe(true);
        intact(s);
    });

    it("swaps cards without handing the discard straight back", () => {
        const deck = new Deck(defs, seeded(9));
        const s = deck.play(holding(deck, "swap#0", "veto#0"), "swap#0", {
            now,
            paid: ["veto#0"],
        });
        expect(s.hand).toHaveLength(2);
        expect(s.hand).not.toContain("veto#0");
        intact(s);
    });

    it("copies a card with Duplicate and leaves the original", () => {
        const deck = new Deck(defs, seeded(10));
        const s = holding(deck, "duplicate#0", "expand#0", "move#0");
        expect(deck.copyable(s, "duplicate#0")).toEqual(["expand#0"]);
        const next = deck.play(s, "duplicate#0", { now, as: "expand#0" });
        expect(next.hand).toContain("expand#0");
        expect(next.hand).not.toContain("duplicate#0");
        expect(next.limit).toBe(7);
    });

    it("needs enough minutes for a time-bonus cost", () => {
        const deck = new Deck(defs, seeded(11));
        const s = holding(deck, "costly#0", "t10#0", "t30#0");
        expect(() =>
            deck.play(s, "costly#0", { now, paid: ["t10#0"] }),
        ).toThrow();
        intact(deck.play(s, "costly#0", { now, paid: ["t30#0"] }));
    });

    it("searches the deck and follows up on a wrong guess", () => {
        const deck = new Deck(defs, seeded(12));
        let s = deck.play(holding(deck, "search#0", "t10#0"), "search#0", {
            now,
        });
        expect(s.hand).toEqual([]);
        expect(() => deck.answer(s, "radar", true, now)).toThrow();
        s = deck.pick(s, "guess");
        s = deck.play(s, s.hand[0], { now });
        s = deck.follow(s, s.active[0].key, now);
        expect(s.hand).toHaveLength(2);
        expect(s.active[0].until).toBe(now + 60 * 60_000);
        expect(() => deck.follow(s, s.active[0].key, now)).toThrow();
        intact(s);
    });

    it("blocks new draws over the hand limit", () => {
        const deck = new Deck(defs, seeded(13));
        const hand = [0, 1, 2, 3, 4, 5, 6].map((n) => `t10#${n}`);
        const s = holding(deck, ...hand);
        expect(deck.overBy(s)).toBe(1);
        expect(() => deck.answer(s, "photos", true, now)).toThrow();
        expect(deck.overBy(deck.discard(s, "t10#0"))).toBe(0);
    });

    it("adds up time bonuses, random rolls and duplicates", () => {
        const deck = new Deck(defs, (below) => (below === 6 ? 4 : 0)); // rolls 5
        const s = deck.end(
            holding(deck, "t10#0", "t30#0", "trand#0", "duplicate#0", "veto#0"),
        );
        expect(deck.worth(s, "t10#0")).toBe(6);
        expect(deck.worth(s, "trand#0")).toBe(30);
        expect(deck.worth(s, "veto#0")).toBe(0);
        expect(deck.bestCopy(s, "duplicate#0")).toBe("trand#0");
        expect(deck.worth(s, "duplicate#0", "t30#0")).toBe(18);
    });

    it("never loses or clones a card over long random play", () => {
        for (let seed = 1; seed <= 40; seed++) {
            const random = seeded(seed * 7919);
            const deck = new Deck(defs, random);
            let s = deck.newRound(1);
            for (let i = 0; i < 150; i++) {
                if (s.tray) s = deck.keep(s, s.tray.cards.slice(0, 1));
                else if (s.searching) s = deck.pick(s, s.deck[0].split("#")[0]);
                else {
                    const c = s.hand[random(s.hand.length || 1)];
                    try {
                        s =
                            c && (deck.overBy(s) || random(2))
                                ? deck.play(s, c, {
                                      now,
                                      as: deck.copyable(s, c)[0],
                                      paid: deck
                                          .payable(s, c, deck.def(c))
                                          .slice(0, deck.def(c).pay?.n),
                                  })
                                : deck.answer(s, "matching", false, now);
                    } catch {
                        if (c) s = deck.discard(s, c);
                    }
                }
                intact(s);
            }
        }
    });

    it("opens only with the right key", async () => {
        const raw = webcrypto.getRandomValues(new Uint8Array(16));
        const key = await webcrypto.subtle.importKey(
            "raw",
            raw,
            "AES-GCM",
            false,
            ["encrypt"],
        );
        const iv = webcrypto.getRandomValues(new Uint8Array(12));
        const data = await webcrypto.subtle.encrypt(
            { name: "AES-GCM", iv },
            key,
            new TextEncoder().encode(JSON.stringify(defs)),
        );
        const box = {
            iv: Buffer.from(iv).toString("base64"),
            data: Buffer.from(data).toString("base64"),
        };
        const secret = Buffer.from(raw).toString("base64url");
        await expect(unlock(box, secret)).resolves.toEqual(defs);
        await expect(unlock(box, "A".repeat(22))).rejects.toThrow();
        await expect(unlock(box, "")).rejects.toThrow();
    });
});
