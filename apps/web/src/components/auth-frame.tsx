import type { ReactNode } from "react";
import { LogoMark } from "./app-shell.tsx";

/**
 * Frame for the screens before the app opens (sign-in, first-run setup):
 * the masthead band, then one ruled catalogue sheet.
 */
export function AuthFrame({
  title,
  lede,
  children,
  footer,
}: {
  title: string;
  lede: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-band-foreground bg-band text-band-foreground">
        <div className="mx-auto flex h-14 max-w-[1600px] items-center gap-2 px-4 sm:px-6">
          <LogoMark />
          <span className="text-[19px] font-bold tracking-[-0.02em]">LMSafe</span>
        </div>
      </header>
      <main className="grid flex-1 place-items-start justify-center px-4 py-12 sm:py-20">
        <div className="w-full max-w-[27rem]">
          <div className="mb-6 grid gap-1.5">
            <h1 className="text-[26px] leading-tight font-bold tracking-[-0.02em]">{title}</h1>
            <p className="text-[14px] leading-relaxed text-muted-foreground">{lede}</p>
          </div>
          <section className="grid gap-5 border border-border border-t-2 border-t-foreground bg-surface p-5 sm:p-6">
            {children}
          </section>
          {footer ? <div className="mt-5 text-[12.5px] text-muted-foreground">{footer}</div> : null}
        </div>
      </main>
    </div>
  );
}
