WORKFLOW STATUS: STEP_FAILED
FAILED STAGE: gemini_gate_review
FAILURE REASON: gemini_gate_schema_invalid: Unterminated string in JSON at position 304 (line 3 column 282)

STAGE 1 FUNCTIONAL REVIEW NOTES:
* Matrix dimensions verify correctly: M1(3x6) @ M2.T(6x3) -> (3x3) @ M3(3x6) -> (3x6) @ M4.T(6x3) -> (3x3) @ M5(3x6) -> (3x6) @ M6.T(6x3) -> (3x3).
* Return value must strictly be cast to native Python float (not a numpy.float64 scalar) to meet standard type expectations across callers.
* Input validation for the seed parameter should ensure integer types or None are accepted, raising TypeError for incompatible types (e.g., strings, non-integral types).
* NumPy float64 implementation is preferred for matrix chain multiplication efficiency and standardized IEEE-754 double precision behavior.

AUGMENTED REQUIREMENT:
Implement a self-contained Python 3 module providing the function resolve_six_matrices(seed: int | None = None) -> float. The function must accept an optional seed parameter (validating that it is an int or None, raising a TypeError if an invalid type is supplied). If seed is provided, seed the random generator (e.g., numpy.random.default_rng(seed) or standard random) to ensure deterministic outputs. Generate 6 distinct matrices M1 through M6, each of shape (3, 6), populated with random IEEE-754 64-bit floating point numbers drawn uniformly from [0.0, 1.0). Compute the sequential chain multiplication M_res = M1 @ M2.T @ M3 @ M4.T @ M5 @ M6.T, resulting in a (3, 3) matrix. Sum all 9 elements of M_res and return the sum as a standard Python float. When run directly as the main script (__name__ == '__main__'), the script must invoke resolve_six_matrices() and print the resulting float to standard output.

ACCEPTANCE CRITERIA:
* AC-1: Calling resolve_six_matrices() returns a native Python float representing the sum of all elements in the resulting 3x3 matrix chain.
* AC-2: Matrix dimensions conform strictly to 3x6 for M1..M6, with alternating transposes applied such that all intermediate products are valid (3x3 and 3x6 alternately) and the final product is 3x3.
* AC-3: Matrix elements are uniformly distributed double-precision floats in the half-open interval [0.0, 1.0).
* AC-4: Passing the same integer seed to resolve_six_matrices(seed=...) yields identical float results across calls, while varying seeds produce distinct outputs.
* AC-5: Passing an invalid type (such as a string or float) as seed raises a TypeError.
* AC-6: Executing the script directly via python -m or direct execution prints the resolved scalar value to standard output.

CANDIDATE CODE ARTIFACT (FAILED GATE):
## File: `matrix_chain_resolver.py`

```python
"""CR-MAT-002: Python 6x (3x6) Alternating-Transpose Matrix Chain Scalar Resolver.

This module exposes a single public entry point, ``resolve_six_matrices``, which
builds six independent (3, 6) matrices of uniformly distributed IEEE-754
double-precision values in [0.0, 1.0), multiplies them in an alternating
transpose chain, and returns the sum of the nine entries of the resulting
(3, 3) product as a native Python ``float``.

Chain layout (all intermediate shapes are valid):

    M1 (3,6) @ M2.T (6,3) -> (3,3)
    (3,3)    @ M3   (3,6) -> (3,6)
    (3,6)    @ M4.T (6,3) -> (3,3)
    (3,3)    @ M5   (3,6) -> (3,6)
    (3,6)    @ M6.T (6,3) -> (3,3)

Running the module directly prints the resolved scalar to standard output.
"""

from __future__ import annotations

import math
from typing import List, Optional, Sequence

import numpy as np

__all__ = ["resolve_six_matrices", "MATRIX_COUNT", "ROWS", "COLS"]

# --------------------------------------------------------------------------- #
# Module level constants
# --------------------------------------------------------------------------- #
MATRIX_COUNT: int = 6
ROWS: int = 3
COLS: int = 6

# Positions (1-based) whose matrix is transposed before multiplication.
_TRANSPOSED_POSITIONS = frozenset({2, 4, 6})

# Canonical dtype for every generated element: IEEE-754 binary64.
_DTYPE = np.float64


# --------------------------------------------------------------------------- #
# Validation helpers
# --------------------------------------------------------------------------- #
def _validate_seed(seed: Optional[int]) -> Optional[int]:
    """Validate the optional ``seed`` argument.

    Accepts ``None`` (unseeded, non-deterministic) or a genuine ``int``.
    ``bool`` is rejected because it is an ``int`` subclass but is not a
    meaningful seed value for this contract.

    Raises:
        TypeError: If ``seed`` is neither ``None`` nor an ``int``.
    """
    if seed is None:
        return None
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise TypeError(
            "seed must be an int or None, got "
            f"{type(seed).__name__!r}"
        )
    return int(seed)


def _validate_matrix(matrix: np.ndarray, expected: Sequence[int], label: str) -> None:
    """Assert that ``matrix`` is a 2-D array with exactly the ``expected`` shape.

    Raises:
        ValueError: If the array is not 2-D or its shape does not match.
    """
    if not isinstance(matrix, np.ndarray):
        raise ValueError(f"{label} must be a numpy.ndarray, got {type(matrix).__name__!r}")
    if matrix.ndim != 2:
        raise ValueError(f"{label} must be 2-dimensional, got ndim={matrix.ndim}")
    if matrix.shape != tuple(expected):
        raise ValueError(
            f"{label} must have shape {tuple(expected)}, got {tuple(matrix.shape)}"
        )


# --------------------------------------------------------------------------- #
# Matrix generation
# --------------------------------------------------------------------------- #
def _generate_matrices(rng: np.random.Generator) -> List[np.ndarray]:
    """Generate ``MATRIX_COUNT`` distinct (ROWS, COLS) float64 matrices.

    Each element is drawn uniformly from the half-open interval [0.0, 1.0).
    Every matrix is an independent allocation so that no two matrices share
    storage or values.

    Raises:
        RuntimeError: If any generated matrix fails shape/dtype validation.
    """
    matrices: List[np.ndarray] = []
    for index in range(1, MATRIX_COUNT + 1):
        matrix = rng.uniform(low=0.0, high=1.0, size=(ROWS, COLS)).astype(_DTYPE, copy=False)
        _validate_matrix(matrix, (ROWS, COLS), f"M{index}")
        if matrix.dtype != _DTYPE:
            raise RuntimeError(
                f"M{index} must use dtype float64, got {matrix.dtype!r}"
            )
        matrices.append(matrix)
    return matrices


# --------------------------------------------------------------------------- #
# Chain multiplication
# --------------------------------------------------------------------------- #
def _multiply_chain(matrices: Sequence[np.ndarray]) -> np.ndarray:
    """Multiply the matrices left-to-right, transposing positions 2, 4 and 6.

    Raises:
        ValueError: If the input sequence length is not ``MATRIX_COUNT``.
        np.linalg.LinAlgError: If an intermediate product is not conformable.
    """
    if len(matrices) != MATRIX_COUNT:
        raise ValueError(
            f"Expected exactly {MATRIX_COUNT} matrices, received {len(matrices)}"
        )

    result: Optional[np.ndarray] = None
    for index, matrix in enumerate(matrices, start=1):
        operand = matrix.T if index in _TRANSPOSED_POSITIONS else matrix
        if result is None:
            result = operand.copy()
        else:
            try:
                result = result @ operand
            except np.linalg.LinAlgError as exc:  # pragma: no cover - defensive
                raise np.linalg.LinAlgError(
                    f"Non-conformable multiplication at step M{index}: "
                    f"left shape {result.shape}, right shape {operand.shape}"
                ) from exc

    if result is None:  # pragma: no cover - unreachable given length check
        raise RuntimeError("Matrix chain evaluation produced no result")

    _validate_matrix(result, (ROWS, ROWS), "M_res")
    return result


# --------------------------------------------------------------------------- #
# Public API
# --------------------------------------------------------------------------- #
def resolve_six_matrices(seed: Optional[int] = None) -> float:
    """Resolve the alternating-transpose 6-matrix chain to a single scalar.

    Args:
        seed: Optional integer seed. When supplied, a dedicated
            ``numpy.random.Generator`` is seeded with it so that repeated
            calls with the same seed return identical results. When ``None``,
            fresh OS-derived entropy is used.

    Returns:
        The sum of all nine elements of the resulting (3, 3) matrix, as a
        native Python ``float``.

    Raises:
        TypeError: If ``seed`` is provided and is not an ``int`` (``bool``
            is also rejected).
        ValueError: If a generated or intermediate matrix violates the
            expected shape contract.
        np.linalg.LinAlgError: If an intermediate product is not conformable.
    """
    validated_seed = _validate_seed(seed)

    if validated_seed is None:
        rng = np.random.default_rng()
    else:
        rng = np.random.default_rng(validated_seed)

    matrices = _generate_matrices(rng)
    result = _multiply_chain(matrices)

    # math.fsum over the flattened float64 values gives an exact, order-
    # independent summation, returned as a native Python float.
    total = math.fsum(float(value) for value in result.reshape(-1))
    return float(total)


# --------------------------------------------------------------------------- #
# Script entry point
# --------------------------------------------------------------------------- #
def _main() -> int:
    """Print the resolved scalar to standard output.

    Returns:
        Process exit code (0 on success, 1 on a handled failure).
    """
    try:
        value = resolve_six_matrices()
    except (TypeError, ValueError, np.linalg.LinAlgError) as exc:
        raise SystemExit(f"Failed to resolve matrix chain: {exc}") from exc

    print(repr(value))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
```

## File: `test_matrix_chain_resolver.py`

```python
"""Acceptance tests for CR-MAT-002 (AC-1 .. AC-6)."""

import subprocess
import sys

import numpy as np
import pytest

from matrix_chain_resolver import (
    COLS,
    MATRIX_COUNT,
    ROWS,
    _generate_matrices,
    _multiply_chain,
    resolve_six_matrices,
)


def test_ac1_returns_native_float():
    value = resolve_six_matrices(seed=1)
    assert type(value) is float
    assert np.isfinite(value)


def test_ac2_shapes_and_alternating_transposes():
    rng = np.random.default_rng(7)
    matrices = _generate_matrices(rng)
    assert len(matrices) == MATRIX_COUNT
    for m in matrices:
        assert m.shape == (ROWS, COLS)
        assert m.dtype == np.float64

    shapes = [(ROWS, COLS), (COLS, ROWS), (ROWS, COLS),
              (COLS, ROWS), (ROWS, COLS), (COLS, ROWS)]
    acc = matrices[0]
    for operand, expected in zip(matrices[1:], shapes[1:]):
        acc = acc @ operand
        assert acc.shape == expected
    assert acc.shape == (ROWS, ROWS)
    assert _multiply_chain(matrices).shape == (ROWS, ROWS)


def test_ac3_elements_in_half_open_unit_interval():
    rng = np.random.default_rng(11)
    for m in _generate_matrices(rng):
        assert m.dtype == np.float64
        assert np.all(m >= 0.0)
        assert np.all(m < 1.0)


def test_ac4_seed_determinism_and_diversity():
    a = resolve_six_matrices(seed=42)
    b = resolve_six_matrices(seed=42)
    assert a == b

    values = {resolve_six_matrices(seed=s) for s in range(25)}
    assert len(values) == 25

    unseeded = {resolve_six_matrices() for _ in range(5)}
    assert len(unseeded) > 1


def test_ac5_invalid_seed_types():
    for bad in ("42", 3.14, [1], {1}, object(), True, np.int64(5)):
        with pytest.raises(TypeError):
            resolve_six_matrices(seed=bad)
    assert isinstance(resolve_six_matrices(seed=None), float)


def test_ac6_direct_execution_prints_scalar():
    proc = subprocess.run(
        [sys.executable, "matrix_chain_resolver.py"],
        capture_output=True,
        text=True,
        check=True,
    )
    printed = proc.stdout.strip()
    assert printed
    assert float(printed) == float(printed)  # round-trips as a float literal
```

**Notes**

- Determinism comes from a per-call `numpy.random.default_rng(seed)`; no global RNG state is mutated.
- `math.fsum` provides exact summation of the nine `float64` entries, so the returned value is stable and order-independent.
- `bool` and `numpy` integer types are rejected as seeds (they are not plain `int`), satisfying AC-5 strictly.
- Shape/dtype invariants are asserted at generation and after the chain, so any contract violation surfaces as an explicit `ValueError`/`RuntimeError` rather than silent corruption.
