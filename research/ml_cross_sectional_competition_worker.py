#!/usr/bin/env python3
"""Single-process cross-sectional model competition worker.

Loads the panel matrix once, then runs ridge / elastic_net / lightgbm / shallow_mlp
across all folds without respawning Python.
"""
import gc
import json
import os
import sys


def _peak_rss_bytes():
    try:
        import resource
        usage = resource.getrusage(resource.RUSAGE_SELF)
        rss = getattr(usage, "ru_maxrss", 0)
        if sys.platform == "darwin":
            return int(rss)
        return int(rss) * 1024
    except Exception:
        return None


def _resolve_threads():
    raw = os.environ.get("ASHARE_LIGHTGBM_THREADS") or os.environ.get("ASHARE_BLAS_THREADS") or "1"
    try:
        return max(1, int(raw))
    except Exception:
        return 1


def _build_xy(rows, features, label, indices):
    import numpy as np
    x, y = [], []
    for idx in indices:
        row = rows[idx]
        x.append([np.nan if row.get(name) is None else float(row[name]) for name in features])
        y.append(float(row[label]))
    return np.asarray(x, dtype=float), np.asarray(y, dtype=float)


def _fit_sklearn_model(model_name, task, seed, payload):
    from sklearn.impute import SimpleImputer
    from sklearn.linear_model import Ridge, ElasticNet, RidgeClassifier, LogisticRegression
    from sklearn.neural_network import MLPRegressor, MLPClassifier
    from sklearn.pipeline import Pipeline
    from sklearn.preprocessing import StandardScaler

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

    return Pipeline([
        ("imputer", SimpleImputer(strategy="median")),
        ("scaler", StandardScaler()),
        ("model", estimator),
    ])


def _predict_sklearn(pipeline, task, x_test):
    if task == "classification" and hasattr(pipeline, "predict_proba"):
        return pipeline.predict_proba(x_test)[:, 1]
    if task == "classification" and hasattr(pipeline, "decision_function"):
        return pipeline.decision_function(x_test)
    return pipeline.predict(x_test)


def _coefficients(pipeline, features):
    import numpy as np
    fitted = pipeline.named_steps["model"]
    if not hasattr(fitted, "coef_"):
        return None
    coef = np.asarray(fitted.coef_)
    coef = coef[0] if coef.ndim > 1 else coef
    return sorted(
        [{"feature": name, "coefficient": float(value), "abs_coefficient": abs(float(value))}
         for name, value in zip(features, coef)],
        key=lambda item: item["abs_coefficient"], reverse=True
    )


def _fit_lightgbm(x_train, y_train, x_val, y_val, payload, task):
    import lightgbm as lgb
    import numpy as np

    params = payload.get("lightgbm") or {}
    threads = _resolve_threads()
    lgb_params = {
        "objective": "regression" if task != "classification" else "binary",
        "metric": "rmse" if task != "classification" else "binary_logloss",
        "verbosity": -1,
        "num_leaves": int(params.get("num_leaves", 31)),
        "learning_rate": float(params.get("learning_rate", 0.05)),
        "feature_fraction": float(params.get("feature_fraction", 0.9)),
        "bagging_fraction": float(params.get("bagging_fraction", 0.8)),
        "bagging_freq": int(params.get("bagging_freq", 1)),
        "min_child_samples": int(params.get("min_child_samples", 20)),
        "reg_alpha": float(params.get("reg_alpha", 0.0)),
        "reg_lambda": float(params.get("reg_lambda", 0.0)),
        "seed": int(payload.get("seed") or 42),
        "num_threads": threads,
    }
    n_estimators = int(params.get("n_estimators", 200))
    early_stop = int(params.get("early_stopping_rounds", 30))

    if task == "classification":
        model = lgb.LGBMClassifier(n_estimators=n_estimators, **lgb_params)
    else:
        model = lgb.LGBMRegressor(n_estimators=n_estimators, **lgb_params)

    fit_kwargs = {}
    if x_val is not None and len(y_val) >= 5:
        fit_kwargs["eval_set"] = [(x_val, y_val)]
        fit_kwargs["callbacks"] = [lgb.early_stopping(early_stop, verbose=False)]
    model.fit(x_train, y_train.astype(int) if task == "classification" else y_train, **fit_kwargs)
    return model


def _feature_importance(model, features):
    try:
        importance_gain = model.booster_.feature_importance(importance_type="gain")
        importance_split = model.booster_.feature_importance(importance_type="split")
        total_gain = float(sum(importance_gain)) or 1.0
        ranked = sorted(
            [{
                "feature": name,
                "gain": round(float(importance_gain[index]), 6),
                "split": int(importance_split[index]),
                "gain_pct": round(float(importance_gain[index]) / total_gain, 6),
            } for index, name in enumerate(features)],
            key=lambda item: item["gain"], reverse=True
        )
        return ranked
    except Exception:
        return []


def _run_model(model_name, rows, features, label, splits, task, payload):
    train_idx = splits.get("train") or []
    validation_idx = splits.get("validation") or []
    test_idx = splits.get("test") or []
    if len(train_idx) < 30 or len(test_idx) < 5:
        return {"ok": False, "error": "insufficient_samples", "model": model_name}

    x_train, y_train = _build_xy(rows, features, label, train_idx + validation_idx)
    x_val, y_val = _build_xy(rows, features, label, validation_idx) if validation_idx else (None, None)
    x_test, y_test = _build_xy(rows, features, label, test_idx)

    try:
        if model_name == "lightgbm":
            x_train, y_train = _build_xy(rows, features, label, train_idx)
            x_val, y_val = (
                _build_xy(rows, features, label, validation_idx) if validation_idx else (None, None)
            )
            x_test, y_test = _build_xy(rows, features, label, test_idx)
            model = _fit_lightgbm(x_train, y_train, x_val, y_val, payload, task)
            predictions = model.predict(x_test)
            return {
                "ok": True,
                "model": model_name,
                "task": task,
                "explainable_baseline": False,
                "train_rows": len(x_train),
                "test_rows": len(x_test),
                "predictions": [float(value) for value in predictions],
                "feature_importance": _feature_importance(model, features),
            }

        pipeline = _fit_sklearn_model(model_name, task, int(payload.get("seed") or 42), payload)
        pipeline.fit(x_train, y_train.astype(int) if task == "classification" else y_train)
        predictions = _predict_sklearn(pipeline, task, x_test)
        return {
            "ok": True,
            "model": model_name,
            "task": task,
            "explainable_baseline": model_name in ("ridge", "elastic_net"),
            "train_rows": len(x_train),
            "test_rows": len(x_test),
            "predictions": [float(value) for value in predictions],
            "coefficients": _coefficients(pipeline, features),
        }
    except Exception as exc:
        return {"ok": False, "error": "model_fit_failed", "detail": str(exc), "model": model_name}


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "invalid stdin json", "detail": str(exc)}))
        return

    rows = payload.get("rows") or []
    features = payload.get("feature_names") or []
    label = payload.get("label_name") or "future_excess_rank_5d"
    folds = payload.get("folds") or []
    models = payload.get("models") or ["ridge", "elastic_net", "lightgbm", "shallow_mlp"]
    task = payload.get("task") or (
        "classification" if label == "future_top_quantile_5d" else "regression"
    )

    if not rows or not features or not folds:
        print(json.dumps({"ok": False, "error": "missing_rows_features_or_folds"}))
        return

    fold_results = []
    for fold in folds:
        splits = fold.get("splits") or fold
        model_outputs = {}
        for model_name in models:
            model_outputs[model_name] = _run_model(
                model_name, rows, features, label, splits, task, payload
            )
            gc.collect()
        fold_results.append({
            "fold": fold.get("fold"),
            "models": model_outputs
        })

    print(json.dumps({
        "ok": True,
        "schema": "ml_cross_sectional_competition_worker.v1",
        "shared_matrix_loaded_once": True,
        "row_count": len(rows),
        "feature_count": len(features),
        "fold_count": len(fold_results),
        "model_count": len(models),
        "worker_meta": {
            "peak_rss_bytes": _peak_rss_bytes(),
            "blas_threads": os.environ.get("ASHARE_BLAS_THREADS"),
            "lightgbm_threads": os.environ.get("ASHARE_LIGHTGBM_THREADS"),
        },
        "folds": fold_results
    }))


if __name__ == "__main__":
    main()
