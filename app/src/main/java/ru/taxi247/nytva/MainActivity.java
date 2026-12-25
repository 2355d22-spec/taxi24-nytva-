package ru.taxi247.nytva;
import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.graphics.Color;
import android.view.Gravity;
import android.widget.*;
public class MainActivity extends Activity {
 LinearLayout root;
 TextView label(String s,int n){TextView t=new TextView(this);t.setText(s);t.setTextSize(n);t.setTextColor(Color.rgb(25,35,50));t.setPadding(0,8,0,8);return t;}
 EditText field(String s){EditText e=new EditText(this);e.setSingleLine(true);e.setHint(s);return e;}
 Button btn(String s){Button b=new Button(this);b.setText(s);return b;}
 public void onCreate(Bundle b){super.onCreate(b);root=new LinearLayout(this);root.setOrientation(1);root.setPadding(18,18,18,18);root.setBackgroundColor(Color.rgb(246,248,251));ScrollView sc=new ScrollView(this);sc.addView(root);setContentView(sc);TextView h=label("Такси 24/7 Нытва",26);h.setGravity(Gravity.CENTER);root.addView(h);if(BuildConfig.APP_ROLE.equals("PASSENGER"))passenger();else driver();}
 void passenger(){root.addView(label("Заказать поездку",20));root.addView(field("Адрес подачи"));root.addView(field("Куда едем?"));root.addView(label("Время поездки",16));Spinner when=new Spinner(this);when.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,new String[]{"Сейчас","Предварительно"}));root.addView(when);root.addView(label("Оплата",16));Spinner pay=new Spinner(this);pay.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,new String[]{"Наличными","Переводом через СБП"}));root.addView(pay);Button order=btn("Заказать такси");order.setOnClickListener(v->new AlertDialog.Builder(this).setMessage("Демонстрационный экран. Для реального заказа требуется сервер.").setPositiveButton("ОК",null).show());root.addView(order);}
 void driver(){root.addView(label("Кабинет водителя",20));root.addView(label("Статус: не на линии",16));Switch line=new Switch(this);line.setText("Выйти на линию");root.addView(line);Switch quiet=new Switch(this);quiet.setText("Не беспокоить");root.addView(quiet);root.addView(label("Заказы появятся после подключения серверной части.",15));root.addView(btn("Мои поездки"));root.addView(btn("Статистика"));root.addView(btn("Чат водителей"));}
}
