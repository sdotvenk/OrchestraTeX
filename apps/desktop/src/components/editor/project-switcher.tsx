"use client";

import { CaretDownIcon, CheckIcon, FolderOpenIcon } from "@phosphor-icons/react";
import { ToolbarMenu } from "@/components/ui/toolbar-menu";
import { pathSync } from "@/lib/path";
import type { RecentProject } from "@/lib/recent-projects";

export function ProjectSwitcher({
  projectPath,
  recentProjects,
  onSelectProject,
  onOpenFolder,
  open,
  onOpenChange,
}: {
  projectPath: string;
  recentProjects: RecentProject[];
  onSelectProject: (path: string) => void;
  onOpenFolder: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const currentName = pathSync.basename(projectPath) || projectPath;
  return (
    <ToolbarMenu
      label={`Switch project: ${currentName}`}
      className="min-w-0 max-w-[220px]"
      triggerClassName="font-medium"
      align="left"
      trigger={
        <>
          <span className="min-w-0 truncate">{currentName}</span>
          <CaretDownIcon className="size-3 shrink-0 text-muted" aria-hidden="true" />
        </>
      }
      open={open}
      onOpenChange={onOpenChange}
      items={[
        ...recentProjects.map((project) => ({
          id: project.path,
          label: project.name || pathSync.basename(project.path),
          icon:
            project.path === projectPath ? (
              <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
            ) : undefined,
          onSelect: () => {
            if (project.path !== projectPath) onSelectProject(project.path);
          },
        })),
        {
          id: "open-folder",
          label: "Open folder…",
          icon: <FolderOpenIcon className="size-4 shrink-0" aria-hidden="true" />,
          onSelect: onOpenFolder,
        },
      ]}
    />
  );
}
