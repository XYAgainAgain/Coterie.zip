import { useEffect, useRef } from 'preact/hooks';
import { useSignal, useSignalEffect } from '@preact/signals';
import { onActivateKey } from '../../utils/onActivateKey';
import { rulesOpenSection, rulesPulse } from '../../state/panel';
import { getCachedRules, getRulesPending, prefetchRules } from '../../utils/rulesCache';

/* Module-scoped: a per-component ref resets on every tab switch and re-fires the flash */
let lastRulesPulse = 0;

export function RulesPanel() {
  const rules = useSignal(getCachedRules());
  const failed = useSignal(false);
  const live = useRef(true);

  function load() {
    failed.value = false;
    let p = getRulesPending();
    if (!p) { prefetchRules(); p = getRulesPending(); }
    if (!p) { rules.value = getCachedRules(); failed.value = !rules.value; return; }
    p.then(r => {
      if (!live.current) return;
      rules.value = r;
      failed.value = !r;
    });
  }

  useEffect(() => {
    live.current = true;
    if (!rules.value) load();
    return () => { live.current = false; };
  }, []);

  /* The Coterie "More Info" pill's pulse; the nonce keeps a manual section toggle from re-pulsing */
  useSignalEffect(() => {
    const nonce = rulesPulse.value;
    const open = rulesOpenSection.value;
    const ready = rules.value;
    if (!nonce || nonce === lastRulesPulse || !ready || open == null) return;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const rafId = requestAnimationFrame(() => {
      /* Consumed only once the frame runs, so a cancelled frame retries on the next effect run */
      lastRulesPulse = nonce;
      const p = document.querySelector('.vamp-rules-body p:nth-of-type(2)') as HTMLElement | null;
      if (!p) return;
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      p.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
      p.classList.add('vamp-rules-pulse');
      timeoutId = setTimeout(() => p.classList.remove('vamp-rules-pulse'), 2600);
    });
    return () => { cancelAnimationFrame(rafId); clearTimeout(timeoutId); };
  });

  if (!rules.value) {
    return (
      <div class="vamp-rpanel-scroll">
        {failed.value && (
          <p class="vamp-rules-intro" role="alert">
            Couldn't load the rules.{' '}
            <button type="button" class="vamp-btn vamp-btn--sm" onClick={load}>Retry</button>
          </p>
        )}
      </div>
    );
  }
  const { title, intro, sections } = rules.value;

  return (
    <div class="vamp-rpanel-scroll">
      {title && <div class="vamp-rules-title" dangerouslySetInnerHTML={{ __html: title }} />}
      <div class="vamp-rules-intro" dangerouslySetInnerHTML={{ __html: intro }} />
      {sections.map(s => {
        const open = rulesOpenSection.value === s.title;
        const toggle = () => { rulesOpenSection.value = rulesOpenSection.value === s.title ? null : s.title; };
        return (
        <div key={s.title} class={`vamp-move-section ${open ? 'vamp-move-section--open' : ''}`}>
          <div class="vamp-move-section__bar" role="button" tabIndex={0} aria-expanded={open}
            onClick={toggle} onKeyDown={onActivateKey(toggle)}>
            <span class="vamp-move-section__name">{s.title}</span>
          </div>
          {open && (
            <div class="vamp-move-section__body vamp-rules-body"
              dangerouslySetInnerHTML={{ __html: s.body }}
            />
          )}
        </div>
        );
      })}
    </div>
  );
}
