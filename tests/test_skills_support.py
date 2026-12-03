from pathlib import Path

import pytest

from agents590.aibowers_agent.skills_support import (
    activate_skill,
    build_skill_catalog,
    discover_skills,
    parse_skill,
)


def write_skill(path: Path, name: str, description: str, body: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n{body}\n",
        encoding="utf-8",
    )
    return path


def test_discover_skills_skips_empty_and_prefers_project_client_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    project_dir = tmp_path / "project"
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    preferred = write_skill(
        project_dir / ".copilot" / "skills" / "shared" / "SKILL.md",
        "shared",
        "Project version",
        "Project instructions.",
    )
    write_skill(
        project_dir / ".agents" / "skills" / "shared" / "SKILL.md",
        "shared",
        "Generic version",
        "Generic instructions.",
    )
    write_skill(
        project_dir / ".copilot" / "skills" / "empty" / "SKILL.md",
        "empty",
        "Empty body",
        "",
    )
    invalid_path = project_dir / ".copilot" / "skills" / "invalid" / "SKILL.md"
    invalid_path.parent.mkdir(parents=True, exist_ok=True)
    invalid_path.write_text("not valid front matter", encoding="utf-8")

    skills = discover_skills(project_dir, "copilot")

    assert [skill["name"] for skill in skills] == ["shared"]
    assert skills[0]["location"] == preferred.resolve()
    assert "Skipping invalid skill" in caplog.text


def test_parse_skill_logs_and_skips_missing_front_matter_delimiter(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    skill_path = tmp_path / "SKILL.md"
    skill_path.write_text("name: invalid\n---\nInstructions.", encoding="utf-8")

    assert parse_skill(skill_path) is None
    assert "Skipping invalid skill" in caplog.text


def test_parse_skill_logs_and_skips_non_mapping_front_matter(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    skill_path = tmp_path / "SKILL.md"
    skill_path.write_text("---\n- not\n- a mapping\n---\nInstructions.", encoding="utf-8")

    assert parse_skill(skill_path) is None
    assert "Skipping invalid skill" in caplog.text


def test_catalog_and_activation_use_skill_metadata_and_body(tmp_path: Path) -> None:
    skill_path = write_skill(
        tmp_path / "skills" / "demo" / "SKILL.md",
        "demo",
        "Demonstration skill",
        "Follow these instructions.",
    )
    skill = parse_skill(skill_path)
    assert skill is not None
    skills = [skill]

    assert build_skill_catalog(skills) == "- **demo**: Demonstration skill"
    activated = activate_skill("demo", skills)
    assert activated == {
        "name": "demo",
        "instructions": "Follow these instructions.",
        "directory": str(skill_path.parent),
    }
