import { useEffect, useRef, useState } from 'preact/hooks';
import { guideStepIndex } from '../../state/guide';

interface CutoutRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function measureSpotlight(): CutoutRect | null {
  const els = document.querySelectorAll('.guide-spotlight');
  if (els.length === 0) return null;
  let t = Infinity, l = Infinity, r = -Infinity, b = -Infinity;
  els.forEach(el => {
    const box = el.getBoundingClientRect();
    /* display:none targets report an all-zero rect that would drag the union to the origin */
    if (box.width === 0 && box.height === 0) return;
    t = Math.min(t, box.top);
    l = Math.min(l, box.left);
    r = Math.max(r, box.right);
    b = Math.max(b, box.bottom);
  });
  if (t === Infinity) return null;
  return { top: t, left: l, width: r - l, height: b - t };
}

function sameRect(a: CutoutRect | null, b: CutoutRect | null): boolean {
  if (!a || !b) return a === b;
  return a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height;
}

export function SpotlightOverlay() {
  const [rect, setRect] = useState<CutoutRect | null>(null);
  const lastRect = useRef<CutoutRect | null>(null);

  useEffect(() => {
    /* Hold the previous cutout while a new step's target mounts; once settled, no target means full dim */
    let settled = false;
    let observed: Element[] = [];
    const resizeObs = new ResizeObserver(() => schedule());
    const update = () => {
      const measured = measureSpotlight();
      if (measured) lastRect.current = measured;
      else if (settled) lastRect.current = null;
      setRect(prev => sameRect(prev, measured) ? prev : measured);
      const targets = Array.from(document.querySelectorAll('.guide-spotlight'));
      if (targets.length !== observed.length || targets.some((el, i) => el !== observed[i])) {
        resizeObs.disconnect();
        targets.forEach(el => resizeObs.observe(el));
        observed = targets;
      }
    };
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; update(); });
    };

    const raf = requestAnimationFrame(update);
    const t1 = setTimeout(update, 200);
    const t2 = setTimeout(() => { settled = true; update(); }, 600);
    /* Targets can appear, move, or change size without a step change */
    const mutationObs = new MutationObserver(schedule);
    mutationObs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);

    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(frame);
      clearTimeout(t1);
      clearTimeout(t2);
      mutationObs.disconnect();
      resizeObs.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [guideStepIndex.value]);

  const active = rect ?? lastRect.current;
  if (!active) return <div class="spotlight-overlay" />;

  const pad = 6;
  return (
    <div
      class="spotlight-cutout"
      style={{
        top: `${active.top - pad}px`,
        left: `${active.left - pad}px`,
        width: `${active.width + pad * 2}px`,
        height: `${active.height + pad * 2}px`,
      }}
    />
  );
}
