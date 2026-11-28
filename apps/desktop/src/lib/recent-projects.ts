"use client";

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { pathSync } from "@/lib/path";

const STORAGE_KEY = "recent-projects";
const MAX_PROJECTS = 10;

export type RecentProject = {
  path: string;
  name: string;
  lastOpened: number;
};

export function useRecentProjects() {
  const [projects, setProjects] = useState<RecentProject[]>([]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as RecentProject[];
        setProjects(parsed.sort((a, b) => b.lastOpened - a.lastOpened));
      }
    } catch {
      // Ignore parse errors
    }
  }, []);

  const saveProjects = useCallback((newProjects: RecentProject[]) => {
    const sorted = newProjects.sort((a, b) => b.lastOpened - a.lastOpened);
    setProjects(sorted);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sorted));
  }, []);

  const addProject = useCallback(
    (path: string, aliases: string[] = []) => {
      const existing = projects.filter((p) => p.path !== path && !aliases.includes(p.path));
      const newProject: RecentProject = {
        path,
        name: pathSync.basename(path),
        lastOpened: Date.now(),
      };
      const updated = [newProject, ...existing].slice(0, MAX_PROJECTS);
      saveProjects(updated);
    },
    [projects, saveProjects],
  );

  const removeProject = useCallback(
    (path: string) => {
      const updated = projects.filter((p) => p.path !== path);
      saveProjects(updated);
      void invoke("forget_recent_project", { path }).catch(console.error);
    },
    [projects, saveProjects],
  );

  const clearAll = useCallback(() => {
    setProjects([]);
    localStorage.removeItem(STORAGE_KEY);
    void invoke("forget_recent_project").catch(console.error);
  }, []);

  return { projects, addProject, removeProject, clearAll };
}
