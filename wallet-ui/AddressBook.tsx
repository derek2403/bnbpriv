"use client";
// Profile > Address book: names for the addresses you send to, with add, rename and delete. Send's recipient list
// shows the same contacts (SendPage.tsx). Kept on this device only (addressBook.ts).
import { useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";

// With the extension: on a case-insensitive disk "./addressBook" and "./AddressBook" could resolve to the same file.
import { NAME_MAX, addressProblem, checkAddress, shortAddress, useAddressBook, type Contact } from "./addressBook.ts";
import { errorText } from "./errors";

const plain = (e: unknown) => errorText(e);

function ContactRow({ contact, book }: { contact: Contact; book: ReturnType<typeof useAddressBook> }) {
  const [mode, setMode] = useState<"" | "edit" | "delete">("");
  const [name, setName] = useState(contact.name);
  const [error, setError] = useState("");
  if (mode === "edit")
    return (
      <form
        className="abForm"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            book.rename(contact.address, name);
            setMode("");
            setError("");
          } catch (err) {
            setError(plain(err));
          }
        }}
      >
        <input autoFocus aria-label={`New name for ${contact.name}`} value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="key sm primary" disabled={!name.trim()}>
          Save
        </button>
        <button
          type="button"
          className="key sm"
          onClick={() => {
            setName(contact.name);
            setError("");
            setMode("");
          }}
        >
          Cancel
        </button>
        {error && <p className="asError">{error}</p>}
      </form>
    );
  return (
    <div className="abRow">
      <span className="sndPerson abAvatar" aria-hidden>
        {contact.name[0]?.toUpperCase()}
      </span>
      <span className="abWho" title={contact.address}>
        <strong>{contact.name}</strong>
        <small>{shortAddress(contact.address)}</small>
      </span>
      {mode === "delete" ? (
        <span className="abActions">
          <button type="button" className="key sm danger" onClick={() => book.remove(contact.address)}>
            Delete
          </button>
          <button type="button" className="key sm" onClick={() => setMode("")}>
            Keep
          </button>
        </span>
      ) : (
        <span className="abActions">
          <button type="button" className="key icon sm ghost abIcon" aria-label={`Rename ${contact.name}`} title="Rename" onClick={() => setMode("edit")}>
            <Pencil size={16} />
          </button>
          <button type="button" className="key icon sm ghost abIcon" aria-label={`Delete ${contact.name}`} title="Delete" onClick={() => setMode("delete")}>
            <Trash2 size={16} />
          </button>
        </span>
      )}
    </div>
  );
}

function AddContact({ book }: { book: ReturnType<typeof useAddressBook> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  if (!open)
    return (
      <button type="button" className="key ghost abAdd" onClick={() => setOpen(true)} disabled={!book.ready}>
        <Plus size={18} />
        Add contact
      </button>
    );
  const typed = address.trim();
  const problem = typed ? addressProblem(typed) : "";
  return (
    <form
      className="abForm abNew"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          book.add(name, typed);
          setName("");
          setAddress("");
          setError("");
          setOpen(false);
        } catch (err) {
          setError(plain(err));
        }
      }}
    >
      <input autoFocus aria-label="Contact name" placeholder="Name" value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} />
      <input
        aria-label="Contact address"
        placeholder="0x address"
        value={address}
        onChange={(e) => {
          setAddress(e.target.value);
          setError("");
        }}
        aria-invalid={problem !== ""}
        autoComplete="off"
        spellCheck={false}
      />
      <span className="abButtons">
        <button type="submit" className="key sm primary" disabled={!name.trim() || !checkAddress(typed)}>
          Save
        </button>
        <button
          type="button"
          className="key sm"
          onClick={() => {
            setOpen(false);
            setError("");
          }}
        >
          Cancel
        </button>
      </span>
      {problem && !error && <p className="asError">{problem}</p>}
      {error && <p className="asError">{error}</p>}
    </form>
  );
}

export default function AddressBookCard() {
  const book = useAddressBook();
  return (
    <section className="dkCard dkSettings abCard">
      <span className="dkLabel">Address book</span>
      <p className="abNote">Kept on this device only and not encrypted, like browser bookmarks.</p>
      {book.contacts.map((c) => (
        <ContactRow key={c.address} contact={c} book={book} />
      ))}
      <AddContact book={book} />
    </section>
  );
}

/** "Save as contact" under a new address in Send's recipient list. Not a form: it sits inside that list's form. */
export function SaveContact({ address }: { address: string }) {
  const book = useAddressBook();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  if (saved) return <p className="sndNote abSaved">Saved as {saved}</p>;
  if (!book.ready || book.find(address)) return null;
  if (!open)
    return (
      <button type="button" className="key ghost sm abSave" onClick={() => setOpen(true)}>
        <Plus size={16} />
        Save as contact
      </button>
    );
  const save = () => {
    try {
      setSaved(book.add(name, address).name);
    } catch (err) {
      setError(plain(err));
    }
  };
  return (
    <div className="abForm abInline">
      <input
        autoFocus
        aria-label="Contact name"
        placeholder="Name"
        value={name}
        maxLength={NAME_MAX}
        onChange={(e) => {
          setName(e.target.value);
          setError("");
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (name.trim()) save();
        }}
      />
      <button type="button" className="key sm primary" disabled={!name.trim()} onClick={save}>
        Save
      </button>
      <button type="button" className="key sm" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {error && <p className="asError">{error}</p>}
    </div>
  );
}
