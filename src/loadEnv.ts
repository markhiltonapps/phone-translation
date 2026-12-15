import dotenv from 'dotenv';

/**
 * Loads .env so its values win over variables already set in the system
 * environment. Otherwise an old OPENAI_API_KEY set in Windows (or a shell
 * profile) for another project is silently used instead of the one in .env.
 *
 * Returns the names (never the values) of the variables .env replaced.
 */
export default function loadEnvFile(path?: string): string[] {
  const before = { ...process.env };
  const { parsed } = dotenv.config({ path, override: true, quiet: true });
  if (!parsed) return [];
  return Object.keys(parsed).filter(
    (key) => !!before[key] && before[key] !== parsed[key],
  );
}
