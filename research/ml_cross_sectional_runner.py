#!/usr/bin/env python3
"""Deterministic explainable/challenger runner for PIT cross-sectional panels."""
import json
import sys


def main():
    try:
        payload = json.load(sys.stdin)
        import numpy as np
        from sklearn.impute import SimpleImputer
        from sklearn.linear_model import Ridge, ElasticNet, RidgeClassifier, LogisticRegression
        from sklearn.neural_network import MLPRegressor, MLPClassifier
        from sklearn.pipeline import Pipeline
        from sklearn.preprocessing import StandardScaler
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "runner_initialization_failed", "detail": str(exc)}))
        return

    rows = payload.get("rows") or []
    features = payload.get("feature_names") or []
    label = payload.get("label_name") or "future_excess_rank_5d"
    splits = payload.get("splits") or {}
    model_name = payload.get("model") or "ridge"
    task = payload.get("task") or ("classification" if label == "future_top_quantile_5d" else "regression")
    seed = int(payload.get("seed") or 42)

    def xy(indices):
        x, y = [], []
        for idx in indices:
            row = rows[idx]
            x.append([np.nan if row.get(name) is None else float(row[name]) for name in features])
            y.append(float(row[label]))
        return np.asarray(x, dtype=float), np.asarray(y, dtype=float)

    train_idx = splits.get("train") or []
    validation_idx = splits.get("validation") or []
    test_idx = splits.get("test") or []
    if len(train_idx) < 30 or len(test_idx) < 5:
        print(json.dumps({"ok": False, "error": "insufficient_samples"}))
        return
    x_train, y_train = xy(train_idx + validation_idx)
    x_test, y_test = xy(test_idx)

    if task == "classification":
        if model_name == "ridge":
            estimator = RidgeClassifier(alpha=float(payload.get("alpha") or 1.0))
        elif model_name == "elastic_net":
            estimator = LogisticRegression(
                penalty="elasticnet", solver="saga", l1_ratio=float(payload.get("l1_ratio") or 0.5),
                C=float(payload.get("c") or 1.0), max_iter=2000, random_state=seed
            )
        elif model_name == "shallow_mlp":
            estimator = MLPClassifier(
                hidden_layer_sizes=(32,), alpha=0.01, max_iter=300, early_stopping=True,
                shuffle=False, random_state=seed
            )
        else:
            raise ValueError(f"unsupported classification model: {model_name}")
    else:
        if model_name == "ridge":
            estimator = Ridge(alpha=float(payload.get("alpha") or 1.0))
        elif model_name == "elastic_net":
            estimator = ElasticNet(
                alpha=float(payload.get("alpha") or 0.001), l1_ratio=float(payload.get("l1_ratio") or 0.5),
                max_iter=5000, random_state=seed
            )
        elif model_name == "shallow_mlp":
            estimator = MLPRegressor(
                hidden_layer_sizes=(32,), activation="relu", alpha=0.01, max_iter=300,
                early_stopping=True, shuffle=False, random_state=seed
            )
        else:
            raise ValueError(f"unsupported regression model: {model_name}")

    pipeline = Pipeline([
        ("imputer", SimpleImputer(strategy="median")),
        ("scaler", StandardScaler()),
        ("model", estimator),
    ])
    try:
        pipeline.fit(x_train, y_train.astype(int) if task == "classification" else y_train)
        if task == "classification" and hasattr(pipeline, "predict_proba"):
            predictions = pipeline.predict_proba(x_test)[:, 1]
        elif task == "classification" and hasattr(pipeline, "decision_function"):
            predictions = pipeline.decision_function(x_test)
        else:
            predictions = pipeline.predict(x_test)
        fitted = pipeline.named_steps["model"]
        coefficients = None
        if hasattr(fitted, "coef_"):
            coef = np.asarray(fitted.coef_)
            coef = coef[0] if coef.ndim > 1 else coef
            coefficients = sorted(
                [{"feature": name, "coefficient": float(value), "abs_coefficient": abs(float(value))}
                 for name, value in zip(features, coef)],
                key=lambda item: item["abs_coefficient"], reverse=True
            )
        print(json.dumps({
            "ok": True,
            "schema": "ml_cross_sectional_model_output.v1",
            "model": model_name,
            "task": task,
            "explainable_baseline": model_name in ("ridge", "elastic_net"),
            "train_rows": len(x_train),
            "test_rows": len(x_test),
            "predictions": [float(value) for value in predictions],
            "coefficients": coefficients,
        }))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "model_fit_failed", "detail": str(exc), "model": model_name}))


if __name__ == "__main__":
    main()
