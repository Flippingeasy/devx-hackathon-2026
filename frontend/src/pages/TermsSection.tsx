import { Field, Hash, Notice, TermsDetails } from "../components";
import { type CanonicalTerms, type TermsForm, termsFromFile, termsFromForm, termsPath } from "../terms";

/** What the funder has given for the terms: stated in the form, or a file loaded from disk. */
export type TermsInput = {
  mode: "write" | "file";
  form: TermsForm;
  file: { name: string; text: string } | null;
};

export const NEW_TERMS: TermsInput = {
  mode: "write",
  form: { name: "", policyId: "", assetName: "", exclude: "", epoch: "1d", snapshots: "1h" },
  file: null,
};

/**
 * The terms the input gives, in canonical form; `canonical` says whether a
 * loaded file already was. Null while nothing has been given.
 */
export type ResolvedTerms = { terms: CanonicalTerms; canonical: boolean } | { error: string } | null;

export function resolveTerms(input: TermsInput): ResolvedTerms {
  if (input.mode === "file") return input.file ? termsFromFile(input.file.text) : null;
  const { name, policyId, assetName, exclude } = input.form;
  if (!name.trim() && !policyId.trim() && !assetName.trim() && !exclude.trim()) return null;
  const result = termsFromForm(input.form);
  return "error" in result ? result : { terms: result.terms, canonical: true };
}

/** Save `text` as a file named `name`, byte for byte. */
function download(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The Create page's terms: state them or load a file, then see the canonical text and its hash. */
export function TermsSection({ input, onChange }: { input: TermsInput; onChange: (next: TermsInput) => void }) {
  const resolved = resolveTerms(input);
  const setForm = (patch: Partial<TermsForm>) => onChange({ ...input, form: { ...input.form, ...patch } });

  const onPick = (list: FileList | null) => {
    const file = list?.[0];
    if (!file) return;
    void file.text().then(
      (text) => onChange({ ...input, file: { name: file.name, text } }),
      () => onChange({ ...input, file: { name: file.name, text: "" } }),
    );
  };

  return (
    <>
      <h2>Terms</h2>
      <p className="muted">
        The campaign commits to its terms: who qualifies for rewards and how each epoch's budget is split among them.
        Only their hash goes on chain, and it never changes.
      </p>
      <fieldset className="choice">
        <legend className="field-label">How to give the terms</legend>
        <label className="radio">
          <input
            type="radio"
            name="terms-mode"
            checked={input.mode === "write"}
            onChange={() => onChange({ ...input, mode: "write" })}
          />
          State them here
        </label>
        <label className="radio">
          <input
            type="radio"
            name="terms-mode"
            checked={input.mode === "file"}
            onChange={() => onChange({ ...input, mode: "file" })}
          />
          Load a terms file
        </label>
      </fieldset>

      {input.mode === "write" ? (
        <div className="form-grid">
          <Field label="Name" hint="What the campaign rewards, for people to read.">
            <input type="text" value={input.form.name} onChange={(e) => setForm({ name: e.target.value })} />
          </Field>
          <Field label="Qualifying asset: policy id" hint="Holding this asset is what qualifies. 28 bytes of hex.">
            <input
              type="text"
              spellCheck={false}
              value={input.form.policyId}
              onChange={(e) => setForm({ policyId: e.target.value })}
            />
          </Field>
          <Field label="Qualifying asset: name" hint="Hex; empty for a token without a name.">
            <input
              type="text"
              spellCheck={false}
              value={input.form.assetName}
              onChange={(e) => setForm({ assetName: e.target.value })}
            />
          </Field>
          <Field label="Epoch length" hint="A whole number and a unit, such as 1d or 12h.">
            <input type="text" placeholder="1d" value={input.form.epoch} onChange={(e) => setForm({ epoch: e.target.value })} />
          </Field>
          <Field label="Snapshot cadence" hint="How often holdings are sampled, such as 1h.">
            <input
              type="text"
              placeholder="1h"
              value={input.form.snapshots}
              onChange={(e) => setForm({ snapshots: e.target.value })}
            />
          </Field>
          <Field
            label="Never qualify (optional)"
            wide
            hint="One per line: an address, key:HASH or script:HASH, such as a pool script holding the asset for others."
          >
            <textarea
              rows={3}
              spellCheck={false}
              value={input.form.exclude}
              onChange={(e) => setForm({ exclude: e.target.value })}
            />
          </Field>
        </div>
      ) : (
        <div className="inline-form">
          <label className="button">
            Open terms file…
            <input
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                onPick(e.target.files);
                e.target.value = ""; // so the same file can be picked again
              }}
            />
          </label>
          {input.file && <span className="mono small">{input.file.name}</span>}
        </div>
      )}

      {resolved === null ? (
        <p className="muted small">
          {input.mode === "write" ? "State the terms above." : "Load the terms file the campaign should follow."}
        </p>
      ) : "error" in resolved ? (
        <p className="field-error">{resolved.error}</p>
      ) : (
        <div className="terms-result">
          <TermsDetails terms={resolved.terms.terms} />
          {!resolved.canonical && (
            <Notice tone="info">
              <p>
                This file is not in canonical form. The campaign commits to the canonical text below, so publish that
                text, not the file you loaded.
              </p>
            </Notice>
          )}
          <pre className="terms-text">{resolved.terms.text}</pre>
          <p className="small">
            Hash, which the campaign stores: <Hash value={resolved.terms.hash} keep={10} />
          </p>
          <div className="actions">
            <button
              type="button"
              onClick={() => download(resolved.terms.text, `${resolved.terms.hash}.json`)}
            >
              Download terms file
            </button>
          </div>
          <Notice tone="warn">
            <p>
              You must publish this file exactly as downloaded: the campaign stores only its hash, so without the file
              nobody can read the terms or check an epoch against them. Beside this app it goes at{" "}
              <code>public{termsPath(resolved.terms.hash)}</code>.
            </p>
          </Notice>
        </div>
      )}
    </>
  );
}
