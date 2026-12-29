import { createContext, useContext, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { usePersistedState } from '../workspace/layoutPrefs';

export const PROPS_SECTIONS_KEY = 'nb.props.sections';

interface PropsSectionsState {
  isOpen: (id: string) => boolean;
  toggle: (id: string) => void;
}

const PropsSectionsContext = createContext<PropsSectionsState>({
  isOpen: () => true,
  toggle: () => {},
});

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Holds the Properties panel's collapsed section IDs, persisted across sessions. */
export function PropsSectionsProvider({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = usePersistedState<string[]>(PROPS_SECTIONS_KEY, [], isStringArray);
  const value: PropsSectionsState = {
    isOpen: (id) => !collapsed.includes(id),
    toggle: (id) => setCollapsed((prev) => (prev.includes(id) ? prev.filter((k) => k !== id) : [...prev, id])),
  };
  return <PropsSectionsContext.Provider value={value}>{children}</PropsSectionsContext.Provider>;
}

type SectionProps = {
  id: string;
  title: string;
  className?: string;
  children: ReactNode;
} & Omit<ComponentPropsWithoutRef<'section'>, 'id' | 'title' | 'className' | 'children'>;

/** Collapsible section inside the Properties panel; open by default and remembered by `id`. */
export function PropsSection({ id, title, className, children, ...rest }: SectionProps) {
  const { isOpen, toggle } = useContext(PropsSectionsContext);
  const open = isOpen(id);
  return (
    <section className={`props-section${open ? '' : ' collapsed'}${className ? ` ${className}` : ''}`} {...rest}>
      <h4>
        <button type="button" className="props-section-toggle" aria-expanded={open} onClick={() => toggle(id)}>
          <svg viewBox="0 0 8 6" width="8" height="6" className={open ? '' : 'shut'} aria-hidden="true">
            <polyline points="1,1.2 4,4.2 7,1.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
          </svg>
          {title}
        </button>
      </h4>
      {open && children}
    </section>
  );
}
