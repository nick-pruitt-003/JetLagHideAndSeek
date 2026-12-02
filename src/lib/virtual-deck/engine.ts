/**
 * Rules for the private virtual Hider Deck (/deck/). Pure functions over a
 * plain JSON state so the page can save, restore and undo it.
 *
 * No card text lives here: card definitions arrive decrypted at runtime, and
 * this file only knows the generic operations they can ask for.
 */
export type Size = 0 | 1 | 2;
export type PerSize = [number, number, number];
export type Category =
    "photos" | "weather" | "matching" | "radar" | "thermometer";

export interface Payment {
    /** Discard this many other cards. */
    n?: number;
    /** …of this kind only. */
    kind?: CardDef["kind"];
    /** The deck picks them, not the hider. */
    random?: boolean;
    /** Discard every other card… */
    all?: boolean;
    /** …except this kind. */
    not?: CardDef["kind"];
    /** Discard time bonuses worth at least this many minutes. */
    minutes?: PerSize;
}

export interface CardDef {
    id: string;
    name: string;
    kind: "time" | "power" | "curse";
    qty: number;
    text: string;
    cost?: string;
    note?: string | null;
    minutes?: PerSize;
    multiplier?: PerSize;
    pay?: Payment;
    draw?: number;
    limit?: number;
    duplicate?: boolean;
    noCopy?: boolean;
    search?: boolean;
    /** Stays listed as active until cleared. */
    lasts?: boolean;
    rule?: string;
    ruleTimer?: PerSize;
    timer?: PerSize;
    attempt?: boolean;
    ask?: "category" | "secret";
    minAnswered?: number;
    follow?: {
        label: string;
        draw: number;
        repeat?: boolean;
        timer?: PerSize;
    };
}

export interface Active {
    key: string;
    id: string;
    note?: string;
    until?: number;
    followed?: boolean;
}

export interface Tray {
    label: string;
    cards: string[];
    draw: number;
    keep: number;
    /** Identical rewards still to come after this one. */
    again: number;
}

export interface DeckState {
    size: Size;
    /** Card instances are "<id>#<n>". The end of the array is the top. */
    deck: string[];
    hand: string[];
    /** Out of play until the next round. */
    out: string[];
    limit: number;
    tray: Tray | null;
    searching: boolean;
    active: Active[];
    answered: number;
    seq: number;
    over: boolean;
    /** Die faces rolled at the end of the round, by card instance. */
    rolls: Record<string, number>;
    log: string[];
}

export type Random = (below: number) => number;

/** Unbiased integer in [0, below). */
export const cryptoRandom: Random = (below) => {
    const max = Math.floor(0x100000000 / below) * below;
    const buf = new Uint32Array(1);
    do crypto.getRandomValues(buf);
    while (buf[0] >= max);
    return buf[0] % below;
};

const HAND_LIMIT = 6;
const START_VETO = "veto#start";

export class Deck {
    readonly defs: CardDef[];
    private readonly byId: Map<string, CardDef>;
    private readonly random: Random;

    constructor(defs: CardDef[], random: Random = cryptoRandom) {
        this.defs = defs;
        this.byId = new Map(defs.map((d) => [d.id, d]));
        this.random = random;
    }

    def(card: string): CardDef {
        const def = this.byId.get(card.split("#")[0]);
        if (!def) throw new Error(`Unknown card ${card}`);
        return def;
    }

    roll() {
        return this.random(6) + 1;
    }

    private shuffle(cards: string[]) {
        const a = [...cards];
        for (let i = a.length - 1; i > 0; i--) {
            const j = this.random(i + 1);
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }

    /** Full deck, plus the one Veto every hider starts with. */
    newRound(size: Size): DeckState {
        return {
            size,
            deck: this.shuffle(
                this.defs.flatMap((d) =>
                    Array.from({ length: d.qty }, (_, i) => `${d.id}#${i}`),
                ),
            ),
            hand: [START_VETO],
            out: [],
            limit: HAND_LIMIT,
            tray: null,
            searching: false,
            active: [],
            answered: 0,
            seq: 0,
            over: false,
            rolls: {},
            log: ["Round started with 1 Veto."],
        };
    }

    private has(s: DeckState, rule: string) {
        return s.active.filter((a) => this.def(a.id).rule === rule);
    }

    /** Discards go back into the live deck, which is then reshuffled. */
    private giveBack(s: DeckState, cards: string[]): DeckState {
        if (!cards.length) return s;
        const noReturn = (c: string) =>
            c === START_VETO ||
            (this.has(s, "sandman").length > 0 && this.def(c).kind !== "time");
        return {
            ...s,
            deck: this.shuffle([
                ...s.deck,
                ...cards.filter((c) => !noReturn(c)),
            ]),
            out: [...s.out, ...cards.filter(noReturn)],
        };
    }

    private take(s: DeckState, n: number): [DeckState, string[]] {
        const count = Math.min(n, s.deck.length);
        const cards = s.deck.slice(s.deck.length - count).reverse();
        return [{ ...s, deck: s.deck.slice(0, s.deck.length - count) }, cards];
    }

    private note(s: DeckState, line: string): DeckState {
        return { ...s, log: [line, ...s.log].slice(0, 60) };
    }

    /** Why the hider can't draw or play right now, if they can't. */
    blocked(s: DeckState): string | null {
        if (s.over) return "The round is over.";
        if (s.searching) return "Pick a card from the deck first.";
        if (s.tray) return "Choose which drawn cards to keep first.";
        return null;
    }

    overBy(s: DeckState) {
        return Math.max(0, s.hand.length - s.limit);
    }

    private assertFree(s: DeckState) {
        const why = this.blocked(s);
        if (why) throw new Error(why);
    }

    /** Reward for a question, with every active curse applied. */
    reward(s: DeckState, category: Category, yes: boolean) {
        const free =
            this.has(s, "freeNext").length > 0 ||
            (category === "photos" && this.has(s, "beholder").length > 0);
        if (free) return { draw: 0, keep: 0, free };
        let [draw, keep] = [2, 1];
        if (category === "photos") [draw, keep] = [1, 1];
        else if (category !== "weather" && !yes) [draw, keep] = [4, 2];
        if (category === "radar" && this.has(s, "bermuda").length)
            [draw, keep] = [2, 1];
        if (category !== "photos") keep += this.has(s, "beholder").length;
        draw += this.has(s, "connoisseur").filter(
            (a) => a.note === category,
        ).length;
        return { draw, keep: Math.min(keep, draw), free };
    }

    /**
     * Log an answered question and deal its reward. `gamble` is the optional
     * die roll some curses allow: 4+ pays twice, 3 or less pays nothing.
     */
    answer(
        s: DeckState,
        category: Category,
        yes: boolean,
        now: number,
        gamble = false,
    ): DeckState {
        this.assertFree(s);
        if (this.overBy(s)) throw new Error("Your hand is over its limit.");
        const { draw, keep, free } = this.reward(s, category, yes);
        const plain = category === "photos" || category === "weather";
        const label = plain ? category : `${category}, ${yes ? "yes" : "no"}`;
        let next: DeckState = { ...s, answered: s.answered + 1 };
        next.active = next.active
            // A free question is used up once it has been answered.
            .filter((a) => this.def(a.id).rule !== "freeNext")
            .filter(
                (a) =>
                    !(
                        this.def(a.id).rule === "bermuda" &&
                        category === "radar" &&
                        yes
                    ),
            )
            .map((a) => {
                const d = this.def(a.id);
                return d.rule === "concussion" && d.ruleTimer && !plain && !yes
                    ? { ...a, until: now + d.ruleTimer[s.size] * 60_000 }
                    : a;
            });
        if (free) return this.note(next, `Answered ${label}: free, no cards.`);
        let again = 0;
        if (gamble) {
            const face = this.roll();
            if (face < 4)
                return this.note(
                    next,
                    `Answered ${label}: rolled ${face}, no cards.`,
                );
            again = 1;
            next = this.note(next, `Rolled ${face}: reward paid twice.`);
        }
        return this.deal(next, `Answered ${label}`, draw, keep, again);
    }

    /** Draw into the tray, outside the normal question rewards. */
    drawOther(s: DeckState, draw: number, keep: number): DeckState {
        this.assertFree(s);
        if (this.overBy(s)) throw new Error("Your hand is over its limit.");
        return this.deal(s, "Other draw", draw, Math.min(keep, draw), 0);
    }

    private deal(
        s: DeckState,
        label: string,
        draw: number,
        keep: number,
        again: number,
    ): DeckState {
        const [next, cards] = this.take(s, draw);
        return this.note(
            { ...next, tray: { label, cards, draw, keep, again } },
            `${label}: drew ${cards.length}, keep ${keep}.`,
        );
    }

    /** How many of the allowed keeps a selection uses. */
    keepCount(s: DeckState, cards: string[]) {
        if (!this.has(s, "pocketwatch").length) return cards.length;
        const times = cards.filter((c) => this.def(c).kind === "time").length;
        return cards.length - times + Math.min(times, 1);
    }

    keep(s: DeckState, cards: string[]): DeckState {
        const tray = s.tray;
        if (!tray) throw new Error("Nothing to keep.");
        if (cards.some((c) => !tray.cards.includes(c)))
            throw new Error("That card wasn't drawn.");
        if (this.keepCount(s, cards) > tray.keep)
            throw new Error(`You can keep ${tray.keep}.`);
        const back = tray.cards.filter((c) => !cards.includes(c));
        const next = this.giveBack(
            { ...s, tray: null, hand: [...s.hand, ...cards] },
            back,
        );
        return tray.again > 0
            ? this.deal(
                  next,
                  "Second reward",
                  tray.draw,
                  tray.keep,
                  tray.again - 1,
              )
            : next;
    }

    discard(s: DeckState, card: string): DeckState {
        this.assertFree(s);
        if (!s.hand.includes(card)) throw new Error("Not in your hand.");
        return this.note(
            this.giveBack({ ...s, hand: s.hand.filter((c) => c !== card) }, [
                card,
            ]),
            `Discarded ${this.label(s, card)}.`,
        );
    }

    label(s: DeckState, card: string) {
        const d = this.def(card);
        if (d.minutes) return `${d.minutes[s.size]} min bonus`;
        if (d.multiplier) return `Random bonus ×${d.multiplier[s.size]}`;
        return d.name;
    }

    /** Cards in hand a Duplicate could be played as. */
    copyable(s: DeckState, duplicate: string) {
        return s.hand.filter((c) => {
            const d = this.def(c);
            return (
                c !== duplicate &&
                d.kind !== "time" &&
                !d.noCopy &&
                !d.duplicate
            );
        });
    }

    /** Cards that could pay for `def` when `card` is the one being played. */
    payable(s: DeckState, card: string, def: CardDef) {
        const pay = def.pay;
        if (!pay) return [];
        return s.hand.filter((c) => {
            const d = this.def(c);
            if (c === card || (pay.not && d.kind === pay.not)) return false;
            if (pay.minutes) return d.minutes !== undefined;
            return !pay.kind || d.kind === pay.kind;
        });
    }

    /** Why these payment cards don't cover the cost, or null if they do. */
    paymentProblem(
        s: DeckState,
        card: string,
        def: CardDef,
        paid: string[],
    ): string | null {
        const pay = def.pay;
        if (!pay) return null;
        const options = this.payable(s, card, def);
        if (pay.all) return null;
        if (pay.minutes) {
            const sum = (cards: string[]) =>
                cards.reduce(
                    (t, c) => t + (this.def(c).minutes?.[s.size] ?? 0),
                    0,
                );
            const need = pay.minutes[s.size];
            if (sum(options) < need)
                return `You need ${need} minutes of time bonuses in hand.`;
            return sum(paid) < need
                ? `Pick ${need} minutes or more (${sum(paid)} so far).`
                : null;
        }
        const n = pay.n ?? 0;
        if (options.length < n)
            return `You need ${n} ${pay.kind ? `other ${pay.kind}` : "other"} card${n === 1 ? "" : "s"} to discard.`;
        if (pay.random) return null;
        if (
            paid.length !== n ||
            paid.some((c) => !options.includes(c)) ||
            new Set(paid).size !== n
        )
            return `Pick ${n} to discard.`;
        return null;
    }

    play(
        s: DeckState,
        card: string,
        opts: {
            as?: string;
            paid?: string[];
            note?: string;
            now: number;
        },
    ): DeckState {
        this.assertFree(s);
        if (!s.hand.includes(card)) throw new Error("Not in your hand.");
        const own = this.def(card);
        if (own.duplicate && !this.copyable(s, card).includes(opts.as ?? ""))
            throw new Error("Pick a card to copy.");
        const def = own.duplicate && opts.as ? this.def(opts.as) : own;
        if (def.kind === "time")
            throw new Error("Time bonuses can't be played.");
        const problem = this.paymentProblem(s, card, def, opts.paid ?? []);
        if (problem) throw new Error(problem);
        let paid = opts.paid ?? [];
        const options = this.payable(s, card, def);
        if (def.pay?.all) paid = options;
        else if (def.pay?.random)
            paid = this.shuffle(options).slice(0, def.pay.n);
        else if (!def.pay) paid = [];

        const gone = [card, ...paid];
        let next: DeckState = {
            ...s,
            hand: s.hand.filter((c) => !gone.includes(c)),
            limit: s.limit + (def.limit ?? 0),
        };
        next = this.note(
            next,
            `Played ${def.name}${own.duplicate ? " (with Duplicate)" : ""}${
                paid.length
                    ? `, discarding ${paid.map((c) => this.label(s, c)).join(", ")}`
                    : ""
            }.`,
        );
        if (def.lasts) {
            next.seq += 1;
            next.active = [
                ...next.active,
                {
                    key: `a${next.seq}`,
                    id: def.id,
                    ...(opts.note ? { note: opts.note } : {}),
                    ...(def.timer
                        ? { until: opts.now + def.timer[s.size] * 60_000 }
                        : {}),
                },
            ];
        }
        // Replacement cards come off the top before the discards go back in,
        // so a card just thrown away can't come straight back.
        if (def.draw) {
            const [drawn, cards] = this.take(next, def.draw);
            next = this.note(
                { ...drawn, hand: [...drawn.hand, ...cards] },
                `Drew ${cards.map((c) => this.label(s, c)).join(", ")}.`,
            );
        }
        next = this.giveBack(next, gone);
        if (def.rule === "sandman")
            next = {
                ...next,
                deck: next.deck.filter((c) => this.def(c).kind === "time"),
                out: [
                    ...next.out,
                    ...next.deck.filter((c) => this.def(c).kind !== "time"),
                ],
            };
        if (def.search) next = { ...next, searching: true };
        return next;
    }

    /** A card whose one attempt failed: gone, with no effect. */
    fail(s: DeckState, card: string): DeckState {
        const next = this.discard(s, card);
        return {
            ...next,
            log: [
                `Missed the attempt for ${this.def(card).name}.`,
                ...next.log.slice(1),
            ],
        };
    }

    /** Finish a deck search by taking one card of the given kind. */
    pick(s: DeckState, id: string): DeckState {
        if (!s.searching) throw new Error("Not searching the deck.");
        const card = s.deck.find((c) => c.split("#")[0] === id);
        if (!card) throw new Error("None left in the deck.");
        return this.note(
            {
                ...s,
                searching: false,
                deck: this.shuffle(s.deck.filter((c) => c !== card)),
                hand: [...s.hand, card],
            },
            `Took ${this.label(s, card)} from the deck.`,
        );
    }

    /** An active curse paid off: draw and keep its cards. */
    follow(s: DeckState, key: string, now: number): DeckState {
        this.assertFree(s);
        const a = s.active.find((x) => x.key === key);
        const f = a && this.def(a.id).follow;
        if (!a || !f || a.followed) throw new Error("Nothing to draw.");
        const [next, cards] = this.take(s, f.draw);
        const active = f.repeat
            ? next.active
            : f.timer
              ? next.active.map((x) =>
                    x.key === key
                        ? {
                              ...x,
                              followed: true,
                              until: now + (f.timer?.[s.size] ?? 0) * 60_000,
                          }
                        : x,
                )
              : next.active.filter((x) => x.key !== key);
        return this.note(
            { ...next, active, hand: [...next.hand, ...cards] },
            `${this.def(a.id).name}: drew ${cards.map((c) => this.label(s, c)).join(", ")}.`,
        );
    }

    /** Rest-of-round effects the hider can't switch off by hand. */
    clearable(a: Active) {
        const rule = this.def(a.id).rule;
        return !rule || rule === "freeNext" || rule === "bermuda";
    }

    clear(s: DeckState, key: string): DeckState {
        const a = s.active.find((x) => x.key === key);
        if (!a) return s;
        return this.note(
            { ...s, active: s.active.filter((x) => x.key !== key) },
            `Cleared ${this.def(a.id).name}.`,
        );
    }

    /** Found: roll every random bonus once (and one die per Duplicate). */
    end(s: DeckState): DeckState {
        this.assertFree(s);
        if (this.overBy(s)) throw new Error("Your hand is over its limit.");
        const rolls: Record<string, number> = {};
        for (const c of s.hand) {
            const d = this.def(c);
            if (d.multiplier || d.duplicate) rolls[c] = this.roll();
        }
        return this.note({ ...s, over: true, rolls }, "Found. Round over.");
    }

    /** Minutes one card adds; a Duplicate needs the bonus it copies. */
    worth(s: DeckState, card: string, copying?: string) {
        const d = this.def(card);
        const source = d.duplicate ? copying && this.def(copying) : d;
        if (!source) return 0;
        if (source.multiplier)
            return source.multiplier[s.size] * (s.rolls[card] ?? 0);
        return source.minutes?.[s.size] ?? 0;
    }

    /** The bonus a Duplicate copies unless the hider picks another. */
    bestCopy(s: DeckState, duplicate: string) {
        return s.hand
            .filter((c) => this.def(c).kind === "time")
            .sort(
                (a, b) =>
                    this.worth(s, duplicate, b) - this.worth(s, duplicate, a),
            )[0];
    }
}

const bytes = (b64: string) =>
    Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
        c.charCodeAt(0),
    );

/** Decrypt the card list, or throw if the link's key is wrong. */
export const unlock = async (
    box: { iv: string; data: string },
    secret: string,
): Promise<CardDef[]> => {
    const key = await crypto.subtle.importKey(
        "raw",
        bytes(secret),
        "AES-GCM",
        false,
        ["decrypt"],
    );
    const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes(box.iv) },
        key,
        bytes(box.data),
    );
    return JSON.parse(new TextDecoder().decode(plain));
};
