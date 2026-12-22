import type { ReactNode } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.tsx";

/** One group of settings: what it does, its state at the top right, then the controls. */
export function SettingsCard({
  title,
  description,
  badge,
  children,
}: {
  title: string;
  description: ReactNode;
  badge?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="grid grid-cols-1 gap-1 last:pb-5">
        <div className="flex min-h-6 items-center justify-between gap-3">
          <CardTitle>{title}</CardTitle>
          {badge}
        </div>
        <CardDescription className="max-w-[70ch]">{description}</CardDescription>
      </CardHeader>
      {children ? <CardContent>{children}</CardContent> : null}
    </Card>
  );
}
