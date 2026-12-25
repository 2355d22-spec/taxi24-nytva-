package ru.taxi247.nytva;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.graphics.Color;
import android.view.Gravity;
import android.view.View;
import android.widget.*;

public class MainActivity extends Activity {
    private LinearLayout root;
    private int ink = Color.rgb(25, 35, 50);
    private int accent = Color.rgb(225, 72, 35);

    private TextView label(String value, int size) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(ink);
        view.setPadding(0, 9, 0, 9);
        return view;
    }

    private EditText field(String hint) {
        EditText edit = new EditText(this);
        edit.setSingleLine(true);
        edit.setHint(hint);
        edit.setTextColor(ink);
        edit.setHintTextColor(Color.rgb(120, 130, 142));
        return edit;
    }

    private Button button(String title) {
        Button button = new Button(this);
        button.setText(title);
        button.setTextColor(Color.WHITE);
        button.setBackgroundTintList(android.content.res.ColorStateList.valueOf(accent));
        return button;
    }

    private void message(String title, String body) {
        new AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(body)
            .setPositiveButton("Понятно", null)
            .show();
    }

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(20, 20, 20, 24);
        root.setBackgroundColor(Color.rgb(246, 248, 251));

        ScrollView scroll = new ScrollView(this);
        scroll.addView(root);
        setContentView(scroll);

        TextView heading = label("ТАКСИ 24/7 Нытва", 25);
        heading.setTypeface(null, android.graphics.Typeface.BOLD);
        heading.setGravity(Gravity.CENTER);
        heading.setTextColor(accent);
        root.addView(heading);

        TextView subtitle = label(
            BuildConfig.APP_ROLE.equals("PASSENGER") ? "Приложение пассажира" : "Приложение водителя", 14);
        subtitle.setGravity(Gravity.CENTER);
        root.addView(subtitle);

        if (BuildConfig.APP_ROLE.equals("PASSENGER")) {
            passenger();
        } else {
            driver();
        }
    }

    private void passenger() {
        root.addView(label("Заказать поездку", 21));
        final EditText pickup = field("Адрес подачи");
        final EditText destination = field("Куда едем?");
        root.addView(pickup);
        root.addView(destination);

        root.addView(label("Когда нужна машина?", 16));
        final Spinner timing = new Spinner(this);
        timing.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item,
            new String[]{"Сейчас", "Предварительно"}));
        root.addView(timing);

        root.addView(label("Способ оплаты", 16));
        final Spinner payment = new Spinner(this);
        payment.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item,
            new String[]{"Наличными", "Переводом через СБП"}));
        root.addView(payment);

        TextView note = label("Стоимость уточняется при оформлении. Маршрут Нытва — Сергино: 1 000 ₽.", 14);
        root.addView(note);

        Button order = button("Заказать такси");
        order.setOnClickListener(v -> {
            String from = pickup.getText().toString().trim();
            String to = destination.getText().toString().trim();
            if (from.isEmpty() || to.isEmpty()) {
                message("Заполните адреса", "Укажите адрес подачи и пункт назначения.");
                return;
            }
            if (timing.getSelectedItemPosition() == 1) {
                message("Предварительный заказ", "Для предварительного заказа потребуется выбрать дату и время. Подключение сервера ещё не выполнено.");
                return;
            }
            String routePrice = "";
            if (from.toLowerCase().contains("нытва") && to.toLowerCase().contains("сергино")) {
                routePrice = "\nФиксированная стоимость маршрута: 1 000 ₽.";
            }
            message("Демонстрационный режим",
                "Адрес подачи: " + from + "\nНазначение: " + to +
                "\nОплата: " + payment.getSelectedItem().toString() + routePrice +
                "\n\nЗаявка не отправлена: сервер заказов ещё не подключён.");
        });
        root.addView(order);
        root.addView(label("Пока это тестовый экран. Реальный заказ будет доступен после подключения сервера.", 13));
    }

    private void driver() {
        root.addView(label("Кабинет водителя", 21));
        final TextView status = label("Статус: не на линии", 17);
        root.addView(status);

        final Switch line = new Switch(this);
        line.setText("Выйти на линию");
        root.addView(line);

        final Switch quiet = new Switch(this);
        quiet.setText("Не беспокоить");
        quiet.setEnabled(false);
        root.addView(quiet);

        line.setOnCheckedChangeListener((button, checked) -> {
            if (!checked) {
                quiet.setChecked(false);
                quiet.setEnabled(false);
                status.setText("Статус: не на линии");
            } else {
                quiet.setEnabled(true);
                status.setText("Статус: на линии");
            }
        });

        quiet.setOnCheckedChangeListener((button, checked) -> {
            if (checked && !line.isChecked()) {
                quiet.setChecked(false);
                return;
            }
            status.setText(checked ? "Статус: на линии · Не беспокоить" :
                (line.isChecked() ? "Статус: на линии" : "Статус: не на линии"));
        });

        root.addView(label("В тестовой версии переключатели меняют только экран. Серверное получение заказов ещё не подключено.", 14));

        Button trips = button("Мои поездки");
        trips.setOnClickListener(v -> message("Мои поездки", "История поездок появится после подключения сервера."));
        root.addView(trips);

        Button stats = button("Статистика заработка");
        stats.setOnClickListener(v -> message("Статистика", "Данные о наличных и СБП появятся после подключения серверной части."));
        root.addView(stats);

        Button chat = button("Чат водителей");
        chat.setOnClickListener(v -> message("Чат водителей", "Чат будет доступен после подключения серверной части."));
        root.addView(chat);
    }
}
