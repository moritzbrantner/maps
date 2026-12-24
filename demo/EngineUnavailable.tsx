import { REPOSITORY_URL } from "./repository";

/** What a visitor sees when the engine itself cannot start, e.g. without WebAssembly. */
export function EngineUnavailable({ error }: { error: unknown }) {
  return (
    <main className="engine-loading" role="alert">
      <h1>Maps engine unavailable</h1>
      <p>
        {typeof WebAssembly === "undefined"
          ? "This page needs WebAssembly, which this browser does not have or has turned off."
          : error instanceof Error
            ? error.message
            : "The Maps engine could not load. Reload to try again."}
      </p>
      <p>
        <button type="button" onClick={() => location.reload()}>
          Reload
        </button>
      </p>
      <a href={REPOSITORY_URL}>Source and documentation on GitHub</a>
    </main>
  );
}
