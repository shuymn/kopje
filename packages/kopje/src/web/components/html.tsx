import { raw } from "hono/html";
import { type Child, createContext, type FC, useContext } from "hono/jsx";

const PageIds = createContext<{ next: number } | null>(null);

export function usePageId(prefix: string): () => string {
  const ids = useContext(PageIds);
  let local = 0;
  return () => (ids === null ? `${prefix}-x${local++}` : `${prefix}-${ids.next++}`);
}

// Without the doctype browsers render in quirks mode.
export const Html: FC<{ lang: string; children?: Child }> = ({ lang, children }) => (
  <>
    {raw("<!DOCTYPE html>")}
    <PageIds.Provider value={{ next: 0 }}>
      <html lang={lang}>{children}</html>
    </PageIds.Provider>
  </>
);
