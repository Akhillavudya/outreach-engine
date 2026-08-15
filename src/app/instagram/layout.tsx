import { ConsoleShell } from "@/components/console-shell";

export default function InstagramLayout({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return <ConsoleShell>{children}</ConsoleShell>;
}
