/** Page controller for the private virtual Hider Deck (/deck/). */
import box from "@/data/virtual-deck.enc.json";
import { registerServiceWorker } from "@/lib/sw-register";
import {
    type Active,
    type CardDef,
    type Category,
    Deck,
    type DeckState,
    type Size,
    unlock,
} from "@/lib/virtual-deck/engine";

const STORE = "virtualDeck";
const KEY_STORE = "virtualDeckKey";
const UNDO_STEPS = 20;
const SIZES = ["Small", "Medium", "Large"];
const SIZE_HINTS = [
    "A town, small city or part of a big one",
    "A major city or metro area",
    "A region or country",
];
const CATEGORIES: [Category, string][] = [
    ["photos", "Photo"],
    ["weather", "Weather"],
    ["matching", "Matching"],
    ["radar", "Radar"],
    ["thermometer", "Thermometer"],
];

interface Saved {
    state: DeckState | null;
    past: DeckState[];
    size: Size;
    copies: Record<string, string>;
}

const esc = (v: unknown) =>
    String(v).replace(
        /[&<>"']/g,
        (c) =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            })[c] ?? c,
    );

/** "[S10, M20, L30]" becomes the number for this game's size. */
const forSize = (text: string, size: Size) =>
    text.replace(
        /\[S(\d+), M(\d+), L(\d+)\]/g,
        (_, s, m, l) => [s, m, l][size],
    );

/** Grid cells (1-9) holding a pip, by face. */
const PIPS = [
    [5],
    [1, 9],
    [1, 5, 9],
    [1, 3, 7, 9],
    [1, 3, 5, 7, 9],
    [1, 3, 4, 6, 7, 9],
];
/** The cube rotation [x, y] that turns each face to the front. */
const TURNS = [
    [0, 0],
    [-90, 0],
    [0, -90],
    [0, 90],
    [90, 0],
    [0, 180],
];

const dieCube = (face: number, i: number) => {
    const [x, y] = TURNS[face - 1];
    return `<div class="die" style="--x:${x}deg;--y:${y}deg;--i:${i}">${PIPS.map(
        (cells) =>
            `<div>${cells.map((c) => `<i style="grid-area:${Math.ceil(c / 3)}/${((c - 1) % 3) + 1}"></i>`).join("")}</div>`,
    ).join("")}</div>`;
};

/** How many dice a casting cost asks for, e.g. "Roll 2 dice". */
const diceIn = (cost = "") =>
    Number(/\broll (\d) dice\b/i.exec(cost)?.[1] ?? 0);

const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const el = (id: string) => document.getElementById(id) as HTMLElement;

const readStore = (key: string) => {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
};

/** The link's key, remembered so a bare bookmark still opens afterwards. */
const findKey = () =>
    decodeURIComponent(location.hash.slice(1)) || readStore(KEY_STORE) || "";

export async function startVirtualDeck() {
    registerServiceWorker();
    addEventListener("hashchange", () => location.reload());
    const key = findKey();
    let defs: CardDef[];
    try {
        defs = await unlock(box, key);
    } catch {
        el("app").innerHTML =
            `<h1>This deck is locked</h1><p class="empty">Open it with the full private link, including everything after the # sign.</p>`;
        return;
    }
    try {
        localStorage.setItem(KEY_STORE, key);
    } catch {
        // Private browsing: the link itself still works.
    }
    // Ask the browser not to evict a hand in the middle of a round.
    navigator.storage?.persist?.().catch(() => undefined);
    run(new Deck(defs));
}

function run(deck: Deck) {
    const app = el("app");
    const sheet = el("sheet") as HTMLDialogElement;
    let saved: Saved = { state: null, past: [], size: 1, copies: {} };
    try {
        const stored = JSON.parse(readStore(STORE) ?? "null");
        // Throws if a saved card no longer exists, which falls back to setup.
        stored?.state?.hand.forEach((c: string) => deck.def(c));
        if (stored) saved = stored;
    } catch {
        // Unreadable save: start from setup.
    }
    /** Cards selected in the tray or as payment. */
    let chosen = new Set<string>();
    /** The card open in the sheet, and what a Duplicate is copying. */
    let open: { card: string; as?: string; note?: string } | null = null;
    let question: { category: Category; yes: boolean } = {
        category: "matching",
        yes: true,
    };
    let toastTimer = 0;

    const toast = (text: string) => {
        const bubble = el("toast");
        bubble.textContent = text;
        // A popover shown last sits above an open sheet.
        bubble.hidePopover();
        bubble.showPopover();
        clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => bubble.hidePopover(), 3500);
    };
    const save = () => {
        try {
            localStorage.setItem(STORE, JSON.stringify(saved));
        } catch {
            toast("This browser isn't saving. Keep this tab open.");
        }
    };
    const commit = (next: DeckState) => {
        if (saved.state)
            saved.past = [...saved.past, saved.state].slice(-UNDO_STEPS);
        saved.state = next;
        chosen = new Set();
        open = null;
        sheet.close();
        save();
        render();
    };

    const cardFace = (
        s: DeckState,
        card: string,
        act: string,
        pressed?: boolean,
    ) => {
        const d = deck.def(card);
        const big = d.minutes
            ? `<strong>${d.minutes[s.size]}<small>minutes</small></strong>`
            : d.multiplier
              ? `<strong>×${d.multiplier[s.size]}<small>die roll</small></strong>`
              : `<span>${esc(forSize(d.text, s.size))}</span>`;
        return `<button type="button" class="card ${d.kind}" data-act="${act}" data-card="${esc(card)}"${
            pressed === undefined ? "" : ` aria-pressed="${pressed}"`
        }><b>${esc(d.name)}</b>${big}${
            d.cost
                ? `<i class="cost">Cost: ${esc(forSize(d.cost, s.size))}</i>`
                : ""
        }</button>`;
    };

    const activeRow = (s: DeckState, a: Active) => {
        const d = deck.def(a.id);
        const label = CATEGORIES.find(([id]) => id === a.note)?.[1] ?? a.note;
        const until = a.until
            ? `<time>${a.until > Date.now() ? `Until ${clock(a.until)}` : `Time was up at ${clock(a.until)}`}</time>`
            : "";
        const buttons = [
            d.follow && !a.followed
                ? `<button type="button" data-act="follow" data-key="${a.key}">${esc(d.follow.label)}: draw ${d.follow.draw}</button>`
                : "",
            deck.clearable(a)
                ? `<button type="button" data-act="clear" data-key="${a.key}">Clear</button>`
                : "",
        ].join("");
        return `<article><h3>${esc(d.name)}</h3><p class="soft">${esc(forSize(d.text, s.size))}</p>${
            label ? `<p>Your pick: <b>${esc(label)}</b></p>` : ""
        }${until}${buttons ? `<div class="row">${buttons}</div>` : ""}</article>`;
    };

    const renderSetup = () => {
        app.innerHTML = `<h1>Hider deck</h1><p class="empty">The full 101-card deck. Your hand stays on this phone, so whoever is hiding opens the link on their own.</p>
<div class="sizes">${SIZES.map(
            (name, i) =>
                `<button type="button" data-act="size" data-n="${i}" aria-pressed="${saved.size === i}">${name} game<small>${SIZE_HINTS[i]}</small></button>`,
        ).join(
            "",
        )}</div><button type="button" class="go" style="width:100%" data-act="start">Shuffle and start hiding</button>`;
    };

    const renderTray = (s: DeckState) => {
        const tray = s.tray;
        if (!tray) return;
        const used = deck.keepCount(s, [...chosen]);
        const pocket = used < chosen.size;
        app.innerHTML = `<h1>Keep up to ${tray.keep}</h1><p class="empty">${esc(tray.label)}. The rest go back into the deck.${
            tray.again ? " The same reward comes again after this one." : ""
        }${pocket ? " Your time bonuses count as one card." : ""}</p>
<div class="cards full">${tray.cards.map((c) => cardFace(s, c, "choose", chosen.has(c))).join("")}</div>
<h2>In your hand (${s.hand.length} of ${s.limit})</h2><p class="soft">${s.hand.map((c) => esc(deck.label(s, c))).join(", ") || "Nothing yet"}</p>
<div class="bar"><button type="button" class="go" data-act="keep"${used > tray.keep ? " disabled" : ""}>${
            used > tray.keep
                ? `Too many: keep ${tray.keep}`
                : chosen.size
                  ? `Keep ${chosen.size}`
                  : "Keep none"
        }</button></div>`;
    };

    const renderSearch = (s: DeckState) => {
        const left = new Set(s.deck.map((c) => c.split("#")[0]));
        app.innerHTML = `<h1>Take any card</h1><p class="empty">Seekers don't need to know which one.</p><div class="cards">${deck.defs
            .filter((d) => left.has(d.id))
            .map((d) => cardFace(s, d.id, "pick"))
            .join("")}</div>`;
    };

    const renderOver = (s: DeckState) => {
        const times = s.hand.filter((c) => deck.def(c).kind === "time");
        let total = 0;
        const rows = s.hand
            .filter((c) => deck.def(c).kind === "time" || deck.def(c).duplicate)
            .map((c) => {
                const d = deck.def(c);
                const copying = d.duplicate
                    ? (saved.copies[c] ?? deck.bestCopy(s, c))
                    : undefined;
                const worth = deck.worth(s, c, copying);
                total += worth;
                const source = copying ? deck.def(copying) : d;
                const rolled = source.multiplier
                    ? ` (rolled ${s.rolls[c]})`
                    : "";
                const select =
                    d.duplicate && times.length
                        ? `<select id="copy-${esc(c)}" data-copy="${esc(c)}" aria-label="Bonus to copy">${times
                              .map(
                                  (t) =>
                                      `<option value="${esc(t)}"${t === copying ? " selected" : ""}>Copy ${esc(deck.label(s, t))}</option>`,
                              )
                              .join("")}</select>`
                        : "";
                return `<li><span>${esc(deck.label(s, c))}${rolled}</span><b>${worth} min</b>${select}</li>`;
            })
            .join("");
        app.innerHTML = `<h1>Found!</h1><p class="total">+${total} <small>minutes</small></p><p class="empty">Add this to your hiding time.</p><ul class="sum">${
            rows || "<li>No time bonuses in hand.</li>"
        }</ul><button type="button" class="go" style="width:100%" data-act="ask-new">Start a new round</button><div class="row"><button type="button" data-act="undo">Undo</button></div>`;
    };

    const renderPlay = (s: DeckState) => {
        const over = deck.overBy(s);
        app.innerHTML = `<div class="top"><div><h1>Your hand</h1><p>${SIZES[s.size]} game, ${s.answered} question${s.answered === 1 ? "" : "s"} answered</p></div><p class="count">${s.hand.length} / ${s.limit}<small>${s.deck.length} in deck</small></p></div>
${over ? `<p class="warn">Over your hand limit. Play or discard ${over} card${over === 1 ? "" : "s"}.</p>` : ""}
${s.hand.length ? `<div class="cards">${s.hand.map((c) => cardFace(s, c, "open")).join("")}</div>` : `<p class="empty">Your hand is empty. Answer a question to draw.</p>`}
${s.active.length ? `<h2>Active curses</h2><div class="active">${s.active.map((a) => activeRow(s, a)).join("")}</div>` : ""}
<details><summary>History</summary><ol class="log">${s.log.map((l) => `<li>${esc(l)}</li>`).join("")}</ol></details>
<div class="bar"><button type="button" class="go" data-act="question"${over ? " disabled" : ""}>I answered a question</button><div class="row"><button type="button" data-act="other"${over ? " disabled" : ""}>Other draw</button><button type="button" data-act="dice">Roll dice</button><button type="button" data-act="undo"${saved.past.length ? "" : " disabled"}>Undo</button><button type="button" data-act="ask-end"${over ? " disabled" : ""}>Found</button></div></div>`;
    };

    function render() {
        const s = saved.state;
        if (!s) renderSetup();
        else if (s.over) renderOver(s);
        else if (s.tray) renderTray(s);
        else if (s.searching) renderSearch(s);
        else renderPlay(s);
    }

    const show = (title: string, body: string) => {
        sheet.innerHTML = `<h2 id="sheet-title">${esc(title)}</h2>${body}`;
        if (!sheet.open) sheet.showModal();
    };
    const closeButton = `<button type="button" data-act="close">Close</button>`;

    const showQuestion = (s: DeckState) => {
        const { category, yes } = question;
        const plain = category === "photos" || category === "weather";
        const r = deck.reward(s, category, yes);
        const gamble =
            !r.free && s.active.some((a) => deck.def(a.id).rule === "fortuna");
        const pick = (act: string, value: string, label: string, on: boolean) =>
            `<button type="button" class="pick" data-act="${act}" data-value="${value}" aria-pressed="${on}">${label}</button>`;
        show(
            "What did they ask?",
            `<div class="options">${CATEGORIES.map(([id, label]) => pick("category", id, label, id === category)).join("")}</div>
${plain ? "" : `<p><b>Your answer</b></p><div class="options">${pick("yes", "1", category === "thermometer" ? "Yes, closer" : "Yes", yes)}${pick("yes", "", category === "thermometer" ? "No, further" : "No", !yes)}</div>`}
<div class="row"><button type="button" class="go" data-act="answer">${r.free ? "Free question: log it" : `Draw ${r.draw}, keep ${r.keep}`}</button></div>
${gamble ? `<div class="row"><button type="button" data-act="gamble">Roll first: 4+ pays twice, 3 or less pays nothing</button></div>` : ""}<div class="row">${closeButton}</div>`,
        );
    };

    const showOther = () =>
        show(
            "Other draw",
            `<p>For anything the question button doesn't cover.</p><div class="options"><label>Draw<input id="other-draw" type="number" inputmode="numeric" min="1" max="20" value="1"></label><label>Keep<input id="other-keep" type="number" inputmode="numeric" min="0" max="20" value="1"></label></div><div class="row"><button type="button" class="go" data-act="draw-other">Draw</button>${closeButton}</div>`,
        );

    const showDice = (faces: number[] = []) => {
        const sum = faces.reduce((a, b) => a + b, 0);
        const result =
            faces.length > 1
                ? `<b>${faces.join(" + ")} = ${sum}</b>${faces.length === 2 ? `<small>As a two-digit number: ${faces.join("")}</small>` : ""}`
                : `<b>${sum}</b>`;
        show(
            "Roll dice",
            `${faces.length ? `<div class="dice" aria-hidden="true">${faces.map(dieCube).join("")}</div><p class="rolled" style="--n:${faces.length}" role="status">${result}</p>` : `<p>How many dice?</p>`}
<div class="row">${[1, 2, 3].map((n) => `<button type="button"${n === faces.length ? ' class="go"' : ""} data-act="roll" data-n="${n}">${n === faces.length ? "Again: " : ""}${n} ${n === 1 ? "die" : "dice"}</button>`).join("")}</div><div class="row">${open ? `<button type="button" data-act="back-to-card">Back to card</button>` : ""}${closeButton}</div>`,
        );
    };

    const showCard = (s: DeckState) => {
        if (!open) return;
        const { card } = open;
        const own = deck.def(card);
        const copies = own.duplicate ? deck.copyable(s, card) : [];
        if (own.duplicate && (!open.as || !copies.includes(open.as)))
            open.as = copies[0];
        const def = open.as ? deck.def(open.as) : own;
        const playable = def.kind !== "time" && !(own.duplicate && !open.as);
        const problem = playable
            ? deck.paymentProblem(s, card, def, [...chosen])
            : null;
        const choosing = playable && def.pay && !def.pay.all && !def.pay.random;
        const options = choosing ? deck.payable(s, card, def) : [];
        if (def.ask === "category" && !open.note) open.note = "matching";
        show(
            deck.label(s, card),
            `<div class="face"><p>${esc(forSize(own.text, s.size))}</p>${own.cost ? `<p><b>Casting cost:</b> ${esc(forSize(own.cost, s.size))}</p>` : ""}</div>
${own.note ? `<p class="soft">${esc(own.note)}</p>` : ""}
${
    copies.length
        ? `<label>Play as a copy of<select id="copy-as" data-change="as">${copies.map((c) => `<option value="${esc(c)}"${c === open?.as ? " selected" : ""}>${esc(deck.label(s, c))}</option>`).join("")}</select></label>${def.cost ? `<p><b>Its cost:</b> ${esc(forSize(def.cost, s.size))}</p>` : ""}`
        : own.duplicate
          ? `<p>Nothing in your hand to copy right now.</p>`
          : ""
}
${def.ask === "category" ? `<label>Question category<select id="card-note" data-change="note">${CATEGORIES.map(([id, label]) => `<option value="${id}"${id === open?.note ? " selected" : ""}>${label}</option>`).join("")}</select></label>` : ""}
${def.ask === "secret" ? `<label>Your secret question<input id="card-note" data-change="note" autocomplete="off" value="${esc(open.note ?? "")}"></label>` : ""}
${def.minAnswered && s.answered < def.minAnswered ? `<p class="warn">You've logged ${s.answered} of the ${def.minAnswered} answered questions this needs.</p>` : ""}
${options.length ? `<p><b>Discard to pay</b></p><div class="options">${options.map((c) => `<button type="button" class="pick" data-act="pay" data-card="${esc(c)}" aria-pressed="${chosen.has(c)}">${esc(deck.label(s, c))}</button>`).join("")}</div>` : ""}
${playable && def.pay?.all ? `<p><b>Playing this discards ${def.pay.not ? "everything in your hand except time bonuses" : "the rest of your hand"}.</b></p>` : ""}
${playable && def.pay?.random ? `<p>The deck picks the card you lose.</p>` : ""}
${problem ? `<p class="soft">${esc(problem)}</p>` : ""}
${playable && diceIn(def.cost) ? `<div class="row"><button type="button" data-act="roll" data-n="${diceIn(def.cost)}">Roll ${diceIn(def.cost)} dice</button></div>` : ""}<div class="row">${playable ? `<button type="button" class="go" data-act="play"${problem ? " disabled" : ""}>${def.kind === "curse" ? "Cost met: cast it" : "Play"}</button>` : ""}${playable && def.attempt ? `<button type="button" data-act="fail">Missed my attempt</button>` : ""}</div>
<div class="row">${def.kind === "curse" ? `<button type="button" data-act="copy">Copy text for seekers</button>` : ""}<button type="button" data-act="discard">Discard</button>${closeButton}</div>`,
        );
    };

    const actions: Record<string, (d: DOMStringMap, s: DeckState) => void> = {
        open: (d) => {
            chosen = new Set();
            open = { card: d.card ?? "" };
            if (saved.state) showCard(saved.state);
        },
        choose: (d) => {
            toggle(d.card);
            render();
        },
        pay: (d, s) => {
            toggle(d.card);
            showCard(s);
        },
        keep: (_, s) => commit(deck.keep(s, [...chosen])),
        pick: (d, s) => commit(deck.pick(s, d.card ?? "")),
        question: (_, s) => showQuestion(s),
        category: (d, s) => {
            question = { ...question, category: d.value as Category };
            showQuestion(s);
        },
        yes: (d, s) => {
            question = { ...question, yes: !!d.value };
            showQuestion(s);
        },
        answer: (_, s) => answer(s, false),
        gamble: (_, s) => answer(s, true),
        other: () => showOther(),
        "draw-other": (_, s) => {
            const value = (id: string) =>
                Math.floor(Number((el(id) as HTMLInputElement).value)) || 0;
            const draw = Math.min(20, value("other-draw"));
            if (draw < 1) return toast("Draw at least 1.");
            commit(deck.drawOther(s, draw, Math.max(0, value("other-keep"))));
        },
        dice: () => {
            open = null;
            showDice();
        },
        roll: (d, s) => {
            // A double tap must not replace a roll nobody has seen yet.
            if (sheet.querySelector(".rolled")?.getAnimations().length) return;
            const faces = Array.from({ length: Number(d.n) }, () =>
                deck.roll(),
            );
            const line = `Dice: ${faces.join(", ")}.`;
            saved.state = { ...s, log: [line, ...s.log].slice(0, 60) };
            save();
            render();
            showDice(faces);
        },
        "back-to-card": (_, s) => showCard(s),
        play: (_, s) => {
            if (!open) return;
            commit(
                deck.play(s, open.card, {
                    as: open.as,
                    paid: [...chosen],
                    note: open.note,
                    now: Date.now(),
                }),
            );
            toast(saved.state?.log.find((l) => l.startsWith("Played")) ?? "");
        },
        fail: (_, s) => open && commit(deck.fail(s, open.card)),
        discard: (_, s) => open && commit(deck.discard(s, open.card)),
        copy: (_, s) => {
            if (!open) return;
            const d = deck.def(open.as ?? open.card);
            navigator.clipboard
                .writeText(`${d.name}: ${forSize(d.text, s.size)}`)
                .then(
                    () => toast("Copied. Paste it to the seekers."),
                    () => toast("Couldn't copy. Send a screenshot instead."),
                );
        },
        follow: (d, s) => commit(deck.follow(s, d.key ?? "", Date.now())),
        clear: (d, s) => commit(deck.clear(s, d.key ?? "")),
        "ask-end": () =>
            show(
                "Have you been found?",
                `<p>This ends the round and adds up your time bonuses.</p><div class="row"><button type="button" class="go" data-act="end">Yes, add it up</button>${closeButton}</div>`,
            ),
        end: (_, s) => {
            saved.copies = {};
            commit(deck.end(s));
        },
        "ask-new": () =>
            show(
                "Start a new round?",
                `<p>Write down your bonus first. All cards get reshuffled and this can't be undone.</p><div class="row"><button type="button" class="go" data-act="new">New round</button>${closeButton}</div>`,
            ),
        new: () => {
            saved = { ...saved, state: null, past: [], copies: {} };
            sheet.close();
            save();
            render();
        },
    };

    const toggle = (card = "") => {
        if (!chosen.delete(card)) chosen.add(card);
    };
    const answer = (s: DeckState, gamble: boolean) => {
        const { category, yes } = question;
        commit(deck.answer(s, category, yes, Date.now(), gamble));
        const line = saved.state?.log.find((l) => /rolled/i.test(l));
        if (gamble && line) toast(line);
    };

    document.addEventListener("click", (e) => {
        if (e.target === sheet) return sheet.close();
        const b = (e.target as Element).closest<HTMLButtonElement>(
            "button[data-act]",
        );
        if (!b) return;
        const act = b.dataset.act ?? "";
        try {
            if (act === "close") sheet.close();
            else if (act === "size") {
                saved.size = Number(b.dataset.n) as Size;
                save();
                render();
            } else if (act === "start") {
                commit(deck.newRound(saved.size));
                scrollTo(0, 0);
            } else if (act === "undo") {
                const last = saved.past.pop();
                if (!last) return;
                saved.state = last;
                chosen = new Set();
                save();
                render();
                toast("Undone.");
            } else if (saved.state) actions[act]?.(b.dataset, saved.state);
        } catch (err) {
            toast(err instanceof Error ? err.message : "That didn't work.");
        }
    });
    document.addEventListener("input", (e) => {
        const t = e.target as HTMLInputElement;
        if (open && t.dataset.change === "note") open.note = t.value;
    });
    document.addEventListener("change", (e) => {
        const t = e.target as HTMLSelectElement;
        if (t.dataset.copy) {
            saved.copies[t.dataset.copy] = t.value;
            save();
            render();
        } else if (open && t.dataset.change === "as" && saved.state) {
            open = { card: open.card, as: t.value };
            chosen = new Set();
            showCard(saved.state);
        }
    });
    // Timers show clock times; refresh when the phone wakes up.
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden && !sheet.open) render();
    });
    render();
}
