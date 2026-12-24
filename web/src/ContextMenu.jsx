import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** The menu under a right click. `items`: {id, label, icon, run, danger}. Closes on anything else. */
export default function ContextMenu({ x, y, items, onClose }) {
  const box = useRef(null);
  const [at, setAt] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const { width, height } = box.current.getBoundingClientRect();
    setAt({
      left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    });
    box.current.querySelector("button")?.focus({ preventScroll: true });
  }, [x, y]);

  useEffect(() => {
    const outside = (e) => { if (!box.current?.contains(e.target)) onClose(); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  const keys = (e) => {
    const all = [...box.current.querySelectorAll("button")];
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus(); }
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); onClose(); }
  };

  return (
    <div ref={box} className="ctx-menu" role="menu" style={at} onKeyDown={keys} onContextMenu={(e) => e.preventDefault()}>
      {items.map((i) => {
        const Icon = i.icon;
        return (
          <button key={i.id} type="button" role="menuitem" className={i.danger ? "danger" : ""} onClick={() => { onClose(); i.run(); }}>
            <Icon /> {i.label}
          </button>
        );
      })}
    </div>
  );
}
