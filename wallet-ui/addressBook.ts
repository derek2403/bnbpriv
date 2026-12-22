"use client";
// The address book: names for addresses you send to, kept in this browser's storage per wallet (keyed by the main
// address), unencrypted, like bookmarks. Nothing here ever leaves the device.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getAddress, type Address } from "viem";

import { getSnap } from "./snap";

export interface Contact {
  name: string;
  /** Checksummed. */
  address: Address;
}

export const NAME_MAX = 32;
const EVENT = "snap-contacts";
const keyOf = (owner: string) => `snap-contacts:${owner.toLowerCase()}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const FULL = /^0x[0-9a-fA-F]{40}$/;
/** Mixed capitals are a checksum: they must match it exactly. getAddress alone would quietly fix a typo instead. */
const badChecksum = (t: string, sum: string) => /[a-f]/.test(t.slice(2)) && /[A-F]/.test(t.slice(2)) && sum !== t;

/** A full 0x address, checksummed; `null` when the text isn't one (or its capitals show a typo). */
export function checkAddress(text: string): Address | null {
  const t = text.trim();
  if (!FULL.test(t)) return null;
  try {
    const sum = getAddress(t);
    return badChecksum(t, sum) ? null : sum;
  } catch {
    return null;
  }
}
/** Why the text isn't a usable address, in plain words; "" when it is. */
export function addressProblem(text: string): string {
  if (checkAddress(text)) return "";
  return FULL.test(text.trim())
    ? "This address has a typo: its capital letters don't match. Check it and paste it again."
    : "Enter a full address: 0x and 40 characters.";
}

function readRaw(owner: string | null) {
  if (!owner) return "";
  try {
    return localStorage.getItem(keyOf(owner)) ?? "";
  } catch {
    return "";
  }
}
function parse(raw: string): Contact[] {
  try {
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(list)) return [];
    return list.flatMap((c) => {
      const address = typeof c?.address === "string" ? checkAddress(c.address) : null;
      const name = typeof c?.name === "string" ? c.name.trim().slice(0, NAME_MAX) : "";
      return address && name ? [{ name, address }] : [];
    });
  } catch {
    return [];
  }
}
function write(owner: string, list: Contact[]) {
  try {
    localStorage.setItem(keyOf(owner), JSON.stringify(list));
  } catch {
    throw new Error("Couldn't save on this device. Storage may be full or blocked.");
  }
  window.dispatchEvent(new Event(EVENT));
}
function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(EVENT, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(EVENT, update);
  };
}

function cleanName(name: string) {
  const n = name.trim().replace(/\s+/g, " ");
  if (!n) throw new Error("Enter a name.");
  if (n.length > NAME_MAX) throw new Error(`Keep the name to ${NAME_MAX} characters.`);
  return n;
}

/** The last main address seen, so a page opened again shows its contacts at once. */
let lastOwner: string | null = null;

/** The main address of the open wallet; `null` until the core answers (or while locked). */
function useOwner() {
  const [owner, setOwner] = useState<string | null>(lastOwner);
  useEffect(() => {
    let live = true;
    void getSnap().then(
      (snap) => {
        try {
          lastOwner = snap.keys.address();
        } catch {
          lastOwner = null; // locked: never fall back to an earlier wallet's address
        }
        if (live) setOwner(lastOwner);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return owner;
}

/** This wallet's contacts, sorted by name, with add, rename and delete. Each change throws a plain message. */
export function useAddressBook() {
  const owner = useOwner();
  const raw = useSyncExternalStore(subscribe, () => readRaw(owner), () => "");
  const contacts = useMemo(() => parse(raw).sort((a, b) => a.name.localeCompare(b.name)), [raw]);

  function current() {
    if (!owner) throw new Error("The wallet is still opening. Try again in a moment.");
    return { owner, list: parse(readRaw(owner)) };
  }
  return {
    ready: owner !== null,
    contacts,
    /** The saved contact for an address, if any. */
    find: (address: string) => contacts.find((c) => same(c.address, address)),
    add(name: string, address: string): Contact {
      const { owner, list } = current();
      const checked = checkAddress(address);
      if (!checked) throw new Error(addressProblem(address));
      const n = cleanName(name);
      const taken = list.find((c) => same(c.address, checked));
      if (taken) throw new Error(`This address is already saved as “${taken.name}”.`);
      const contact = { name: n, address: checked };
      write(owner, [...list, contact]);
      return contact;
    },
    rename(address: string, name: string) {
      const { owner, list } = current();
      const n = cleanName(name);
      write(owner, list.map((c) => (same(c.address, address) ? { ...c, name: n } : c)));
    },
    remove(address: string) {
      const { owner, list } = current();
      write(owner, list.filter((c) => !same(c.address, address)));
    },
  };
}

/** Contacts whose name or address contains the typed text (ignoring case and a leading 0x). */
export function searchContacts(contacts: Contact[], text: string): Contact[] {
  const q = text.trim().toLowerCase();
  if (!q) return contacts;
  const hex = q.startsWith("0x") ? q.slice(2) : q;
  return contacts.filter((c) => c.name.toLowerCase().includes(q) || (hex !== "" && c.address.toLowerCase().slice(2).includes(hex)));
}

/** "0x1234…abcd" */
export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
