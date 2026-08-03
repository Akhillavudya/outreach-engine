import { ConsoleShell } from "@/components/console-shell";

export default function LeadsLayout({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return <ConsoleShell>{children}</ConsoleShell>;
}
