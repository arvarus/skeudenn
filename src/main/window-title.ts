/**
 * The title of the application window: the app's name followed by its version
 * (`Skeudenn 0.27.0`). The version is used as given, never reformatted.
 */
export function windowTitle(version: string): string {
  return `Skeudenn ${version}`;
}
