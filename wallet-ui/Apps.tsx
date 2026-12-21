import { useState } from "react";
import { LayoutGrid, List, Search, SlidersHorizontal } from "lucide-react";
import { categories } from "./data";

export const customize = "Customised your preference";
const filters = ["All", ...new Set(categories.map((c) => c.section))];

function AppMark({ app }: { app: (typeof categories)[number] }) {
  return (
    <svg
      className="appMark"
      viewBox="0 0 80 80"
      aria-hidden
      style={{ background: app.background }}
    >
      <path fill={app.ink} fillRule="evenodd" d={app.mark} />
    </svg>
  );
}

export default function Apps({
  excluded,
  open,
}: {
  excluded: string[];
  open: (name: string) => void;
}) {
  const [filter, setFilter] = useState("All");
  const [query, setQuery] = useState("");
  const [grid, setGrid] = useState(false);
  const results = categories.filter(
    (c) =>
      !excluded.includes(c.name) &&
      (filter === "All" || filter === c.section) &&
      [c.name, c.description, c.mode, ...c.items]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <section className="directory">
      <div className="appHeading">
        <h1>Apps</h1>
        <label className="appSearch">
          <Search size={18} />
          <input
            type="search"
            aria-label="Search apps"
            placeholder="Search apps"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          className="viewMode"
          aria-label={grid ? "List view" : "Grid view"}
          onClick={() => setGrid(!grid)}
        >
          {grid ? (
            <List size={20} />
          ) : (
            <LayoutGrid size={19} fill="currentColor" />
          )}
        </button>
      </div>
      <div className="appFilters">
        {filters.map((f) => (
          <button
            key={f}
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
          >
            {f}
          </button>
        ))}
        <button
          className="preferences"
          aria-label={customize}
          title="Customize apps"
          onClick={() => open(customize)}
        >
          <SlidersHorizontal size={17} />
        </button>
      </div>
      <div className={grid ? "catalog grid" : "catalog"}>
        {results.map((app) => (
          <button
            key={app.name}
            className="appItem"
            aria-label={app.name}
            onClick={() => open(app.name)}
          >
            <AppMark app={app} />
            <span>
              {app.name}
              <small>{app.description}</small>
            </span>
          </button>
        ))}
      </div>
      {!results.length && (
        <div className="noResults">
          <p>
            {excluded.length === categories.length
              ? "All apps are hidden."
              : "No apps match your filters."}
          </p>
          {excluded.length !== categories.length && (
            <button
              onClick={() => {
                setFilter("All");
                setQuery("");
              }}
            >
              Clear filters
            </button>
          )}
          <button onClick={() => open(customize)}>Customize apps</button>
        </div>
      )}
    </section>
  );
}
