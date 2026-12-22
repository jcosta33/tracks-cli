// The port for project boards that pull requests can be put on.
export type Project = { id: string; title: string };

export interface Board {
  // Every open project of the repository's owner that this account can see. Complete, or it refuses.
  projects(): Promise<Project[]>;
  // The projects a pull request is on. Complete, or it refuses.
  projectsOf(pull: number): Promise<Project[]>;
  // Puts the pull request on the project and leaves its fields alone. Repeating it changes nothing.
  add(pull: number, project: Project): Promise<void>;
}
