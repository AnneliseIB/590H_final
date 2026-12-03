"""Support functions for skill discovery and management."""

import logging
from pathlib import Path
from typing import TypedDict

import yaml

logger = logging.getLogger(__name__)


class Skill(TypedDict):
    name: str
    description: str
    location: Path


def discover_skills(project_dir: Path, client_name: str) -> list[Skill]:
    """Find all directories containing SKILL.md files."""

    project_dir = Path(project_dir).resolve()
    home_dir = Path.home()

    # Scan several directory locations for skills
    skill_directories = [
        project_dir / f".{client_name}" / "skills",
        project_dir / ".agents" / "skills",
        home_dir / f".{client_name}" / "skills",
        home_dir / ".agents" / "skills",
    ]

    skills: list[Skill] = []
    seen_names: set[str] = set()

    for directory in skill_directories:
        if directory.exists() and directory.is_dir():
            for skill_path in sorted(directory.rglob("SKILL.md")):
                try:
                    skill = parse_skill(skill_path)
                except (ValueError, yaml.YAMLError) as error:
                    logger.error("Skipping invalid skill %s: %s", skill_path, error)
                    continue
                if skill is None or skill["name"] in seen_names:
                    continue
                skills.append(skill)
                seen_names.add(skill["name"])

    return skills


def _read_skill_document(skill_path: Path) -> tuple[str, str, str] | None:
    try:
        content = Path(skill_path).read_text(encoding="utf-8")
        _, header, body = content.split("---", 2)
        metadata = yaml.safe_load(header)
        return metadata["name"], metadata["description"], body.strip()

    except (OSError, ValueError, KeyError, TypeError, yaml.YAMLError) as error:
        logger.error("Skipping invalid skill %s: %s", skill_path, error)
        return None


def parse_skill(skill_path: Path) -> Skill | None:
    """Extract YAML metadata and markdown instructions."""
    document = _read_skill_document(skill_path)
    if document is None:
        return None
    name, description, body = document

    if not body:
        return

    return {
        "name": name,
        "description": description,
        "location": Path(skill_path).resolve(),
    }


def build_skill_catalog(skills: list[Skill]) -> str:
    """Build a compact catalog of available skills."""
    return "\n".join(f"- **{skill['name']}**: {skill['description']}" for skill in skills)


def activate_skill(skill_name: str, skills: list[Skill]) -> dict[str, str]:
    """Load the full instructions for a selected skill."""

    # Find the requested skill
    skill = next((s for s in skills if s["name"] == skill_name), None)

    if skill is None:
        raise ValueError(f"Skill not found: {skill_name}")

    # Read the full SKILL.md body
    skill_path = Path(skill["location"])
    document = _read_skill_document(skill_path)
    if document is None:
        raise ValueError(f"Skill is invalid: {skill_path}")
    _, _, content = document

    return {"name": skill["name"], "instructions": content, "directory": str(skill_path.parent)}
